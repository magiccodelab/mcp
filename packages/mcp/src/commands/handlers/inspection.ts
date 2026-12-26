/**
 * Inspection, capture, and evaluation commands: `snapshot`, `find`, `get`,
 * `screenshot`, `pdf`, `download`, `eval`, `console`, `requests`, `request`.
 */
import type { Request } from "playwright-core";

import {
  ACTION_TIMEOUT_MS,
  FIND_TIMEOUT_MS,
  resolveOne,
} from "@/commands/actions";
import {
  BODY_TIMEOUT_MS,
  evaluateInPage,
  isNativeFallbackError,
  positional,
  target,
  timeoutFlag,
} from "@/commands/handlers/shared";
import {
  capTailWithMeta,
  capWithMeta,
  compactJson,
  FILE_OUTPUT_CAP,
  outputCap,
  StepError,
} from "@/commands/output";
import { download, DOWNLOAD_MAX_BYTES, pdf } from "@/commands/save";
import {
  runScreenshotCommand,
  screenshotStepTimeoutMs,
} from "@/commands/screenshot-engine";
import {
  find,
  findByRef,
  interactiveOnly,
  render,
  shortRef,
  takeSnapshot,
} from "@/commands/snapshot";
import { parseTarget, type Target, toLocator } from "@/commands/targets";
import {
  type CommandDef,
  type StepContext,
  TIMEOUT_MAX_MS,
} from "@/commands/types";
import type { NativeScriptWorld } from "@/contracts";

const STATIC_TYPES = new Set([
  "image",
  "stylesheet",
  "font",
  "media",
  "script",
  "manifest",
  "texttrack",
]);

const TEXT_MIME_RE =
  /text|json|xml|javascript|ecmascript|html|csv|urlencoded|graphql|ndjson|event-stream|yaml/i;

type NativeQueryResult = {
  found?: boolean;
  count?: number;
  text?: string;
  html?: string;
  attr?: string | null;
  value?: string;
  visible?: boolean;
  rect?: { x: number; y: number; width: number; height: number };
  url?: string;
  title?: string;
  truncated?: boolean;
  totalLength?: number;
  truncatedFields?: Partial<Record<"text" | "html" | "value", number>>;
};

function parseWorldFlag(
  flag: string | true | undefined,
): NativeScriptWorld | undefined {
  if (flag === undefined) return undefined;
  if (flag === true) throw new StepError("--world takes isolated or main");
  const lower = flag.trim().toLowerCase();
  if (lower === "isolated") return "ISOLATED";
  if (lower === "main") return "MAIN";
  throw new StepError("--world takes isolated or main");
}

function parseNonNegInt(
  flag: string | true | undefined,
  name: string,
  fallback: number,
): number {
  if (flag === undefined) return fallback;
  if (flag === true) throw new StepError(`--${name} takes an integer ≥ 0`);
  const n = Number(flag);
  if (!Number.isInteger(n) || n < 0) {
    throw new StepError(`--${name} takes an integer ≥ 0`);
  }
  return n;
}

function parsePosInt(
  flag: string | true | undefined,
  name: string,
): number | undefined {
  if (flag === undefined) return undefined;
  if (flag === true) throw new StepError(`--${name} takes an integer ≥ 1`);
  const n = Number(flag);
  if (!Number.isInteger(n) || n < 1) {
    throw new StepError(`--${name} takes an integer ≥ 1`);
  }
  return n;
}

function parseFormatFlag(flag: string | true | undefined): "text" | "json" {
  if (flag === undefined) return "text";
  if (flag === true) throw new StepError("--format takes text or json");
  const lower = flag.trim().toLowerCase();
  if (lower === "text" || lower === "json") return lower;
  throw new StepError("--format takes text or json");
}

function applyOffsetAndCap(
  ctx: StepContext,
  text: string,
  max: number,
  offset: number,
  hint: string,
): string {
  const totalChars = text.length;
  const sliced = offset > 0 ? text.slice(offset) : text;
  const capped = capWithMeta(
    sliced,
    max,
    sliced.length > max && offset + max < totalChars
      ? `--offset ${offset + max} reads the next chunk, or ${hint}`
      : hint,
  );
  if (capped.truncated || (offset > 0 && offset < totalChars)) {
    ctx.setMeta?.({
      truncated: capped.truncated,
      totalChars,
    });
  }
  if (offset > 0 && offset >= totalChars && totalChars > 0) {
    ctx.note(`offset ${offset} is past end of output (${totalChars} chars)`);
  }
  return capped.text;
}

function printCapped(
  ctx: StepContext,
  text: string,
  max: number,
  hint: string,
  tail = false,
): void {
  const res = tail
    ? capTailWithMeta(text, max, hint)
    : capWithMeta(text, max, hint);
  if (res.truncated) {
    ctx.setMeta?.({ truncated: true, totalChars: res.totalChars });
  }
  ctx.print(res.text);
}

function formatEvalOutput(
  value: unknown,
  options: { raw: boolean; pretty: boolean; savingToFile: boolean },
): string {
  if (options.raw) {
    if (typeof value === "string") return value;
    if (value === undefined) return options.savingToFile ? "" : "undefined";
    return compactJson(value, { pretty: options.pretty });
  }
  if (value === undefined && options.savingToFile) {
    return "null";
  }
  return compactJson(value, { pretty: options.pretty });
}

function matchesStatusFilter(
  expr: string,
  status: number | undefined,
  failure: string | undefined,
): boolean {
  const parts = expr
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) return true;
  return parts.some((part) => {
    if (part === "failed" || part === "error") {
      return Boolean(failure) || (status !== undefined && status >= 400);
    }
    if (part === "pending") return status === undefined && !failure;
    if (status === undefined) return false;
    const rangeMatch = /^([1-5])xx$/.exec(part);
    if (rangeMatch) {
      const digit = Number(rangeMatch[1]);
      return Math.floor(status / 100) === digit;
    }
    const cmpMatch = /^(>=|<=|>|<|=)(\d{3})$/.exec(part);
    if (cmpMatch) {
      const targetCode = Number(cmpMatch[2]);
      switch (cmpMatch[1]) {
        case ">=":
          return status >= targetCode;
        case "<=":
          return status <= targetCode;
        case ">":
          return status > targetCode;
        case "<":
          return status < targetCode;
        default:
          return status === targetCode;
      }
    }
    const exact = Number(part);
    if (Number.isInteger(exact)) return status === exact;
    throw new StepError(
      `Invalid --status filter ${JSON.stringify(part)}. Use a code (200), range (2xx/4xx/5xx), >=400, failed, or pending`,
    );
  });
}

function looksLikeTextBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return true;
  const sampleLen = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return false;
  }
  const sample = buf.subarray(0, sampleLen).toString("utf8");
  const trimmed = sample.trimStart();
  if (/^[{["<]/.test(trimmed)) return true;
  let bad = 0;
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i);
    if (
      code === 0xfffd ||
      (code < 0x20 && code !== 9 && code !== 10 && code !== 13)
    ) {
      bad++;
    }
  }
  return bad / Math.max(1, sample.length) < 0.02;
}

function extractRedirectChain(request: Request): string[] {
  const chain: string[] = [];
  let cur = request.redirectedFrom();
  while (cur) {
    chain.unshift(cur.url());
    cur = cur.redirectedFrom();
  }
  return chain;
}

function nodeLineRole(line: string): string {
  const lastPart = line.includes(" > ")
    ? line.slice(line.lastIndexOf(" > ") + 3)
    : line;
  const cleaned = lastPart.replace(/^- /, "");
  return cleaned.split(/[\s:]/, 1)[0]?.toLowerCase() ?? "";
}

async function nativeQueryUniqueCss(
  ctx: StepContext,
  tabId: number,
  t: Extract<Target, { kind: "css" }>,
  params: Record<string, unknown>,
  waitTimeoutMs = FIND_TIMEOUT_MS,
): Promise<NativeQueryResult | null> {
  const query = async () =>
    (
      await ctx.native.interact(tabId, {
        action: "query",
        params: { selector: t.selector, ...params },
      })
    ).value as NativeQueryResult;

  let res = await query();
  if ((res.count ?? 0) === 0 && waitTimeoutMs > 0) {
    const waited = await ctx.native
      .wait(tabId, { selector: t.selector, timeoutMs: waitTimeoutMs })
      .catch(() => null);
    if (waited?.matched) {
      res = await query();
    }
  }
  const count = res.count ?? 0;
  if (count > 1) {
    throw new StepError(
      `${t.source} matched ${count} elements. Use a ref from \`snapshot -i\`, add --all to read all of them, or pick one with .first() or .nth(i)`,
    );
  }
  if (count === 0) {
    if (ctx.native.strict) {
      throw new StepError(
        `Nothing matches ${t.source}. Run \`find "<text>"\` or \`snapshot -i\` to see what's on the page`,
      );
    }
    return null;
  }
  return res;
}

function handleNativeTruncationNote(
  ctx: StepContext,
  res: NativeQueryResult,
  field: "text" | "html" | "value" | "attr",
  actualLength: number,
): void {
  if (field === "attr") return;
  const fieldTotal = res.truncatedFields?.[field];
  if (typeof fieldTotal === "number" && fieldTotal > actualLength) {
    ctx.setMeta?.({ truncated: true, totalChars: fieldTotal });
    ctx.note(
      `native query truncated at ${actualLength} of ${fieldTotal} characters; narrow the target or use --mode debugger`,
    );
    return;
  }
  if (
    !res.truncatedFields &&
    res.truncated &&
    typeof res.totalLength === "number" &&
    res.totalLength > actualLength
  ) {
    ctx.setMeta?.({ truncated: true, totalChars: res.totalLength });
    ctx.note(
      `native query truncated at ${actualLength} of ${res.totalLength} characters; narrow the target or use --mode debugger`,
    );
  }
}

/**
 * Runs a small DOM extractor script via zero-CDP `native.executeScript` when preferred/available,
 * falling back to Playwright `page.evaluate` in `auto` mode when CSP or target kind requires CDP.
 */
async function runGetExtractor<T>(
  ctx: StepContext,
  t: Target | undefined,
  code: string,
  extraArgs: unknown[],
  fallbackEval: () => Promise<T>,
): Promise<T> {
  if (
    ctx.native?.preferred &&
    ctx.native?.available &&
    (!t || t.kind === "css")
  ) {
    const tabId = ctx.native.requireTabId();
    try {
      const { value } = await ctx.native.executeScript(tabId, {
        world: "ISOLATED",
        code,
        args: [t?.selector ?? null, ...extraArgs],
      });
      const wrapped = value as {
        __bmcpStatus?: string;
        count?: number;
        data?: T;
      };
      if (wrapped?.__bmcpStatus === "multiple") {
        throw new StepError(
          `${t?.source} matched ${wrapped.count} elements. Use a narrower selector or .first()/.nth(i)`,
        );
      }
      if (wrapped?.__bmcpStatus === "missing") {
        if (ctx.native.strict) {
          throw new StepError(`Nothing matches ${t?.source}`);
        }
        return await fallbackEval();
      }
      return (wrapped?.__bmcpStatus === "ok" ? wrapped.data : value) as T;
    } catch (error) {
      if (error instanceof StepError) throw error;
      if (ctx.native.strict || !isNativeFallbackError(error)) {
        throw error;
      }
    }
  }
  return await fallbackEval();
}

const EXTRACT_MARKDOWN_JS = `(__sel) => {
  const root = __sel ? (() => {
    const els = document.querySelectorAll(__sel);
    if (els.length === 0) return { missing: true };
    if (els.length > 1) return { multiple: els.length };
    return els[0];
  })() : (document.querySelector("main, article, [role='main']") || document.body || document.documentElement);
  if (root && root.missing) return { __bmcpStatus: "missing" };
  if (root && root.multiple) return { __bmcpStatus: "multiple", count: root.multiple };
  if (!root) return { __bmcpStatus: "ok", data: "" };
  const SKIP = new Set(["SCRIPT","STYLE","NOSCRIPT","TEMPLATE","SVG","PATH","CANVAS","IFRAME","OBJECT","EMBED","NAV","FOOTER","ASIDE"]);
  const isHidden = (el) => {
    if (el.hidden || el.getAttribute("aria-hidden") === "true") return true;
    const s = window.getComputedStyle(el);
    return s.display === "none" || s.visibility === "hidden";
  };
  const norm = (s) => s.replace(/[ \\t\\r\\n]+/g, " ");
  const abs = (u) => {
    if (!u) return "";
    try { return new URL(u, document.baseURI).href; } catch { return u; }
  };
  const render = (node, listDepth) => {
    if (node.nodeType === 3) return norm(node.nodeValue || "");
    if (node.nodeType !== 1) return "";
    const el = node;
    const tag = el.tagName;
    if (SKIP.has(tag) && !(tag === "NAV" || tag === "FOOTER" || tag === "ASIDE" ? el === root : true)) return "";
    if (tag !== "BODY" && tag !== "HTML" && el !== root && isHidden(el)) return "";
    const kids = () => Array.from(el.childNodes).map((c) => render(c, listDepth)).join("");
    if (/^H[1-6]$/.test(tag)) {
      const text = kids().trim();
      return text ? "\\n\\n" + "#".repeat(Number(tag[1])) + " " + text + "\\n\\n" : "";
    }
    if (tag === "BR") return "\\n";
    if (tag === "HR") return "\\n\\n---\\n\\n";
    if (tag === "PRE") {
      const code = el.querySelector("code");
      const lang = code ? ((/language-([a-z0-9_-]+)/i.exec(code.className) || [])[1] || "") : "";
      const body = (code ? code.textContent : el.textContent) || "";
      return "\\n\\n\`\`\`" + lang + "\\n" + body.replace(/\\n$/, "") + "\\n\`\`\`\\n\\n";
    }
    if (tag === "CODE") {
      const t = (el.textContent || "").trim();
      return t ? "\`" + t.replace(/\`/g, "\\\\\`") + "\`" : "";
    }
    if (tag === "A") {
      const href = el.getAttribute("href");
      const text = kids().trim();
      if (!text) return "";
      if (!href || /^(javascript:|#)/i.test(href)) return text;
      return "[" + text + "](" + abs(href) + ")";
    }
    if (tag === "IMG") {
      const alt = (el.getAttribute("alt") || "").trim();
      const src = el.currentSrc || el.getAttribute("src") || "";
      return src ? "![" + alt + "](" + abs(src) + ")" : "";
    }
    if (tag === "STRONG" || tag === "B") { const t = kids().trim(); return t ? "**" + t + "**" : ""; }
    if (tag === "EM" || tag === "I") { const t = kids().trim(); return t ? "*" + t + "*" : ""; }
    if (tag === "BLOCKQUOTE") {
      const t = kids().trim();
      return t ? "\\n\\n" + t.split(/\\n+/).map((l) => "> " + l).join("\\n") + "\\n\\n" : "";
    }
    if (tag === "UL" || tag === "OL") {
      const ordered = tag === "OL";
      let idx = 0;
      const lines = [];
      for (const child of Array.from(el.children)) {
        if (child.tagName !== "LI") continue;
        idx++;
        const item = Array.from(child.childNodes).map((c) => render(c, listDepth + 1)).join("").trim().replace(/\\n{2,}/g, "\\n" + "  ".repeat(listDepth + 1));
        if (item) lines.push("  ".repeat(listDepth) + (ordered ? idx + ". " : "- ") + item);
      }
      return lines.length ? "\\n\\n" + lines.join("\\n") + "\\n\\n" : "";
    }
    if (tag === "TABLE") {
      const rows = Array.from(el.querySelectorAll("tr")).map((tr) =>
        Array.from(tr.querySelectorAll("th,td")).map((cell) => render(cell, listDepth).trim().replace(/\\|/g, "\\\\|").replace(/\\n+/g, " "))
      ).filter((r) => r.length > 0);
      if (!rows.length) return "";
      const head = "| " + rows[0].join(" | ") + " |";
      const sep = "| " + rows[0].map(() => "---").join(" | ") + " |";
      const body = rows.slice(1).map((r) => "| " + r.join(" | ") + " |");
      return "\\n\\n" + [head, sep, ...body].join("\\n") + "\\n\\n";
    }
    if (tag === "P" || tag === "DIV" || tag === "SECTION" || tag === "ARTICLE" || tag === "MAIN" || tag === "HEADER" || tag === "TR") {
      const t = kids().trim();
      return t ? "\\n\\n" + t + "\\n\\n" : "";
    }
    return kids();
  };
  const out = render(root, 0)
    .replace(/[ \\t]+\\n/g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
  return { __bmcpStatus: "ok", data: out };
}`;

const EXTRACT_LINKS_JS = `(__sel, __limit) => {
  const root = __sel ? (() => {
    const els = document.querySelectorAll(__sel);
    if (els.length === 0) return { missing: true };
    if (els.length > 1) return { multiple: els.length };
    return els[0];
  })() : document;
  if (root && root.missing) return { __bmcpStatus: "missing" };
  if (root && root.multiple) return { __bmcpStatus: "multiple", count: root.multiple };
  const seen = new Set();
  const out = [];
  for (const a of Array.from(root.querySelectorAll("a[href]"))) {
    const raw = a.getAttribute("href") || "";
    if (!raw || /^javascript:/i.test(raw)) continue;
    let href = raw;
    try { href = new URL(raw, document.baseURI).href; } catch {}
    const text = (a.innerText || a.textContent || a.getAttribute("aria-label") || a.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
    const key = href + "\\0" + text;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ text, href });
    if (out.length >= __limit) break;
  }
  return { __bmcpStatus: "ok", data: out };
}`;

const EXTRACT_META_JS = `() => {
  const contentOf = (sel) => document.querySelector(sel)?.getAttribute("content") || undefined;
  const og = {};
  const twitter = {};
  for (const meta of Array.from(document.querySelectorAll("meta[property], meta[name]"))) {
    const prop = meta.getAttribute("property") || "";
    const name = meta.getAttribute("name") || "";
    const val = meta.getAttribute("content") || "";
    if (!val) continue;
    if (prop.startsWith("og:")) og[prop.slice(3)] = val;
    if (name.startsWith("twitter:")) twitter[name.slice(8)] = val;
  }
  const jsonLd = [];
  for (const script of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
    const raw = (script.textContent || "").trim();
    if (!raw) continue;
    try { jsonLd.push(JSON.parse(raw)); } catch { jsonLd.push(raw.slice(0, 500)); }
  }
  return {
    __bmcpStatus: "ok",
    data: {
      url: location.href,
      title: document.title,
      lang: document.documentElement.lang || undefined,
      description: contentOf('meta[name="description"]'),
      canonical: document.querySelector('link[rel="canonical"]')?.href || undefined,
      robots: contentOf('meta[name="robots"]'),
      ...(Object.keys(og).length ? { og } : {}),
      ...(Object.keys(twitter).length ? { twitter } : {}),
      ...(jsonLd.length ? { jsonLd } : {}),
    },
  };
}`;

/**
 * Attempts zero-CDP native execution for `get`.
 * Returns `true` when handled natively, or `false` to escalate to Playwright/CDP in `auto` mode.
 */
async function tryNativeGet(
  ctx: StepContext,
  what: string,
  max: number,
  offset: number,
  waitTimeoutMs: number,
  limit?: number,
): Promise<boolean> {
  if (!ctx.native?.preferred || !ctx.native?.available) return false;
  const tabId = ctx.native.requireTabId();

  if (ctx.args.flags.all) {
    const name =
      what === "attr" ? positional(ctx.args, 1, "<name>") : undefined;
    const t = target(ctx.args, what === "attr" ? 2 : 1);
    if (t.kind !== "css") return false;
    const maxItems = limit ?? 200;
    const outer = !!ctx.args.flags.outer;
    try {
      const { value } = await ctx.native.executeScript(tabId, {
        world: "ISOLATED",
        args: [t.selector, what, outer, name ?? null, maxItems],
        code: `(sel, kind, useOuter, attrName, capCount) => {
          const all = Array.from(document.querySelectorAll(sel));
          const total = all.length;
          const items = all.slice(0, capCount).map((el) => {
            if (kind === "text") {
              return (el.innerText ?? el.textContent ?? "").replace(/\\n{3,}/g, "\\n\\n").trim();
            }
            if (kind === "html") {
              return useOuter ? el.outerHTML : el.innerHTML;
            }
            if (kind === "value") {
              return "value" in el ? String(el.value ?? "") : "";
            }
            if (kind === "box") {
              const r = el.getBoundingClientRect();
              return r.width === 0 && r.height === 0 ? null : { x: r.x, y: r.y, width: r.width, height: r.height };
            }
            if (kind === "attr") {
              return attrName ? el.getAttribute(attrName) : null;
            }
            return null;
          });
          return { total, items };
        }`,
      });
      const res = value as { total?: number; items?: unknown[] } | undefined;
      const totalCount = res?.total ?? 0;
      const items = res?.items ?? [];
      ctx.setMeta?.({ itemCount: totalCount });
      if (totalCount > items.length) {
        ctx.note(`showing ${items.length} of ${totalCount} elements`);
      }
      ctx.print(
        applyOffsetAndCap(
          ctx,
          compactJson(items),
          max,
          offset,
          "use --limit <N>, --offset <N>, --path <file>, or --save to export completely",
        ),
      );
      return true;
    } catch (error) {
      if (error instanceof StepError) throw error;
      if (!ctx.native.strict && isNativeFallbackError(error)) {
        return false;
      }
      throw error;
    }
  }
  const isFullExport = max >= FILE_OUTPUT_CAP;
  const nativeMaxLength = isFullExport ? FILE_OUTPUT_CAP : max + offset + 1024;
  const nativeParamsBase = {
    maxLength: nativeMaxLength,
    ...(isFullExport ? { noTruncate: true } : {}),
  };

  try {
    if (what === "url") {
      const tab = await ctx.native.getTab(tabId);
      ctx.print(tab.url);
      return true;
    }
    if (what === "title") {
      const tab = await ctx.native.getTab(tabId);
      ctx.print(tab.title);
      return true;
    }
    if (what === "count") {
      const t = target(ctx.args, 1);
      if (t.kind !== "css") return false;
      const res = (
        await ctx.native.interact(tabId, {
          action: "query",
          params: { selector: t.selector },
        })
      ).value as NativeQueryResult;
      ctx.print(String(res.count ?? 0));
      return true;
    }
    if (what === "box") {
      const t = target(ctx.args, 1);
      if (t.kind !== "css") return false;
      const res = await nativeQueryUniqueCss(ctx, tabId, t, {}, waitTimeoutMs);
      if (!res) return false;
      if (
        !res.visible ||
        !res.rect ||
        (res.rect.width === 0 && res.rect.height === 0)
      ) {
        throw new StepError(`${t.source} isn't visible`);
      }
      ctx.print(compactJson(res.rect));
      return true;
    }
    if (what === "attr") {
      const name = positional(ctx.args, 1, "<name>");
      const t = target(ctx.args, 2);
      if (t.kind !== "css") return false;
      const res = await nativeQueryUniqueCss(
        ctx,
        tabId,
        t,
        { attr: name, ...nativeParamsBase },
        waitTimeoutMs,
      );
      if (!res) return false;
      const attrVal = res.attr ?? (ctx.savingToFile ? "" : "(none)");
      handleNativeTruncationNote(ctx, res, "attr", attrVal.length);
      ctx.print(
        applyOffsetAndCap(
          ctx,
          attrVal,
          max,
          offset,
          "use --path <file> / --save to export completely",
        ),
      );
      return true;
    }
    if (what === "value") {
      const t = target(ctx.args, 1);
      if (t.kind !== "css") return false;
      const res = await nativeQueryUniqueCss(
        ctx,
        tabId,
        t,
        nativeParamsBase,
        waitTimeoutMs,
      );
      if (!res) return false;
      if (typeof res.value !== "string") {
        if (ctx.native.strict) {
          throw new StepError(`${t.source} has no input value`);
        }
        return false;
      }
      handleNativeTruncationNote(ctx, res, "value", res.value.length);
      ctx.print(
        applyOffsetAndCap(
          ctx,
          res.value,
          max,
          offset,
          "use --path <file> / --save to export completely",
        ),
      );
      return true;
    }
    if (what === "html") {
      const t = ctx.args.positional[1]
        ? parseTarget(ctx.args.positional[1].text)
        : undefined;
      const outer = !!ctx.args.flags.outer;
      if (!t) {
        const res = (
          await ctx.native.interact(tabId, {
            action: "query",
            params: {
              ...(outer ? {} : { selector: "body" }),
              includeHtml: true,
              ...nativeParamsBase,
            },
          })
        ).value as NativeQueryResult;
        const html = res.html ?? "";
        handleNativeTruncationNote(ctx, res, "html", html.length);
        ctx.print(
          applyOffsetAndCap(
            ctx,
            html,
            max,
            offset,
            "use a narrower target, --path <file>, or --save to export the complete HTML",
          ),
        );
        return true;
      }
      if (t.kind !== "css") return false;
      // CSP-immune native query supports both innerHTML and outerHTML (`outerHtml: true`)
      const res = await nativeQueryUniqueCss(
        ctx,
        tabId,
        t,
        {
          includeHtml: true,
          ...(outer ? { outerHtml: true } : {}),
          ...nativeParamsBase,
        },
        waitTimeoutMs,
      );
      if (!res) return false;
      const html = res.html ?? "";
      handleNativeTruncationNote(ctx, res, "html", html.length);
      ctx.print(
        applyOffsetAndCap(
          ctx,
          html,
          max,
          offset,
          "use a narrower target, --path <file>, or --save to export the complete HTML",
        ),
      );
      return true;
    }
    if (what === "text") {
      const t = ctx.args.positional[1]
        ? parseTarget(ctx.args.positional[1].text)
        : undefined;
      if (!t) {
        const res = (
          await ctx.native.interact(tabId, {
            action: "query",
            params: nativeParamsBase,
          })
        ).value as NativeQueryResult;
        const text = (res.text ?? "").replace(/\n{3,}/g, "\n\n").trim();
        handleNativeTruncationNote(ctx, res, "text", text.length);
        ctx.print(
          applyOffsetAndCap(
            ctx,
            text,
            max,
            offset,
            'use a narrower target, `find "<text>"`, --path <file>, or --save to export the complete text',
          ),
        );
        return true;
      }
      if (t.kind !== "css") return false;
      const res = await nativeQueryUniqueCss(
        ctx,
        tabId,
        t,
        nativeParamsBase,
        waitTimeoutMs,
      );
      if (!res) return false;
      const text = (res.text ?? "").replace(/\n{3,}/g, "\n\n").trim();
      handleNativeTruncationNote(ctx, res, "text", text.length);
      ctx.print(
        applyOffsetAndCap(
          ctx,
          text,
          max,
          offset,
          'use a narrower target, `find "<text>"`, --path <file>, or --save to export the complete text',
        ),
      );
      return true;
    }
    return false;
  } catch (error) {
    if (error instanceof StepError) throw error;
    if (!ctx.native.strict && isNativeFallbackError(error)) {
      return false;
    }
    throw error;
  }
}

async function snapshotCommand(ctx: StepContext) {
  const page = await ctx.page();
  const max = outputCap(
    ctx.args.flags.max,
    ctx.savingToFile ? true : undefined,
    ctx.full,
  );
  const timeout = timeoutFlag(ctx.args, FIND_TIMEOUT_MS);
  const depthFlag = ctx.args.flags.depth;
  const depth = depthFlag === undefined ? Infinity : Number(depthFlag);
  if (depthFlag !== undefined && (!Number.isInteger(depth) || depth < 1)) {
    throw new StepError("--depth takes a number ≥ 1");
  }
  const scope = ctx.args.positional[0]
    ? parseTarget(ctx.args.positional[0].text)
    : undefined;
  let scopeRef: string | undefined;
  if (scope?.kind === "ref") {
    scopeRef = scope.ref;
  } else if (scope) {
    const locator = await resolveOne(page, scope, timeout);
    const scopedNodes = (await locator.ariaSnapshotJSON({ mode: "ai" })) as {
      ref?: string;
    }[];
    scopeRef = scopedNodes[0]?.ref;
    if (!scopeRef) {
      throw new StepError(
        `${scope.source} isn't in the accessibility tree (hidden, aria-hidden, or has no ref)`,
      );
    }
  }
  let nodes = await takeSnapshot(page);
  if (scopeRef && scope?.kind !== "ref") scopeRef = shortRef(page, scopeRef);
  if (scopeRef) {
    const node = findByRef(nodes, scopeRef);
    if (!node) {
      throw new StepError(
        scope?.kind === "ref"
          ? `Ref ${scopeRef} isn't on the page anymore. Run \`snapshot -i\` or use a locator`
          : `${scope?.source} isn't in the accessibility tree (hidden or aria-hidden)`,
      );
    }
    nodes = [node];
  }
  if (ctx.args.flags.i) nodes = interactiveOnly(nodes);
  const text = render(nodes, depth);
  if (!text) {
    ctx.print(
      ctx.savingToFile
        ? ""
        : ctx.args.flags.i
          ? "(nothing interactive)"
          : "(empty)",
    );
    return;
  }
  printCapped(
    ctx,
    text,
    max,
    "narrow with a target or --depth, or use --path <file> / --save to export completely",
  );
}

export const inspectionCommands: CommandDef[] = [
  {
    name: "snapshot",
    reads: true,
    outputFile: true,
    saveExt: () => "txt",
    usage:
      "snapshot [<target>] [-i] [--depth N] [--max N|all] [--timeout <ms>] [--path <file>|--save]   # -i: interactive elements, headings, landmarks",
    help: "Prints the accessibility tree with refs (e12, f1e3 in iframes) to use as targets. -i keeps interactive elements, landmarks, headings and cells. A target or --depth narrows it; refs stay valid either way. --path or --save exports the complete output to a file.",
    flags: {
      i: false,
      depth: true,
      max: true,
      path: true,
      save: false,
      timeout: true,
    },
    maxArgs: 1,
    run: snapshotCommand,
  },
  {
    name: "find",
    reads: true,
    outputFile: true,
    saveExt: () => "txt",
    usage:
      'find "<text>" [-i] [--role <role>] [--limit <N>] [--max N|all] [--timeout <ms>] [--path <file>|--save]',
    help: "Prints the snapshot lines whose name, text or URL contain the text (ignoring case), each with its ancestors, so you can act on a ref without a full snapshot. Narrow with -i, --role, or --limit. --path or --save exports the complete output.",
    flags: {
      max: true,
      path: true,
      save: false,
      i: false,
      role: true,
      limit: true,
      timeout: true,
    },
    maxArgs: 1,
    async run(ctx) {
      const page = await ctx.page();
      const query = positional(ctx.args, 0, '"<text>"');
      const roleFilter =
        typeof ctx.args.flags.role === "string"
          ? ctx.args.flags.role.trim().toLowerCase()
          : undefined;
      if (ctx.args.flags.role === true) {
        throw new StepError("--role takes an ARIA role such as button or link");
      }
      const limit = parsePosInt(ctx.args.flags.limit, "limit");
      let nodes = await takeSnapshot(page);
      if (ctx.args.flags.i) nodes = interactiveOnly(nodes);
      let matches = find(nodes, query);
      if (roleFilter) {
        matches = matches.filter((line) => nodeLineRole(line) === roleFilter);
      }
      const totalMatches = matches.length;
      ctx.setMeta?.({ itemCount: totalMatches });
      if (limit !== undefined && matches.length > limit) {
        matches = matches.slice(0, limit);
        ctx.note(`showing ${matches.length} of ${totalMatches} matches`);
      }
      if (!totalMatches) {
        ctx.print(
          ctx.savingToFile ? "" : `No matches for ${JSON.stringify(query)}`,
        );
        return;
      }
      printCapped(
        ctx,
        matches.join("\n"),
        outputCap(
          ctx.args.flags.max,
          ctx.savingToFile ? true : undefined,
          ctx.full,
        ),
        "narrow with -i, --role, or --limit, or use --path <file> / --save to export completely",
      );
    },
  },
  {
    name: "get",
    reads: true,
    outputFile: true,
    saveExt: (args) => {
      const what = args.positional[0]?.text;
      if (args.flags.all || ["box", "links", "meta"].includes(what ?? "")) {
        return "json";
      }
      if (what === "html") return "html";
      if (what === "markdown") return "md";
      return "txt";
    },
    usage:
      "get text|html|value|count|box|markdown|links|meta [<target>] [--outer] [--all] [--limit N] [--offset N] [--max N|all] [--timeout ms] [--path <file>|--save] | get attr <name> <target> | get url | get title",
    help: "text: visible text (page if omitted). html: innerHTML (--outer for outerHTML). markdown: clean Markdown. links: [{text, href}] JSON. meta: title/description/canonical/og/twitter/jsonLd JSON. value: field value. count: match count. box: bounding box JSON. attr: attribute value. --all returns a JSON array for multi-match selectors; --offset slices large text/HTML; --path or --save exports completely without the 10K/75K cap.",
    flags: {
      max: true,
      outer: false,
      all: false,
      limit: true,
      offset: true,
      path: true,
      save: false,
      timeout: true,
    },
    maxArgs: 3,
    async run(ctx) {
      const what = positional(
        ctx.args,
        0,
        "text, html, value, count, box, attr, url, title, markdown, links or meta",
      );
      const validWhat = [
        "text",
        "html",
        "value",
        "count",
        "box",
        "attr",
        "url",
        "title",
        "markdown",
        "links",
        "meta",
      ];
      if (!validWhat.includes(what)) {
        throw new StepError(`get takes ${validWhat.join(", ")}`);
      }
      if (ctx.args.flags.outer && what !== "html") {
        throw new StepError("--outer only goes with `get html`");
      }
      const allFlag = Boolean(ctx.args.flags.all);
      if (allFlag && !["text", "html", "value", "box", "attr"].includes(what)) {
        throw new StepError(
          "--all only goes with `get text`, `html`, `value`, `box`, or `attr`",
        );
      }
      const limit = parsePosInt(ctx.args.flags.limit, "limit");
      const offset = parseNonNegInt(ctx.args.flags.offset, "offset", 0);
      const max = outputCap(
        ctx.args.flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );
      const actionTimeout = timeoutFlag(ctx.args, ACTION_TIMEOUT_MS);

      if (what === "markdown") {
        const t = ctx.args.positional[1]
          ? parseTarget(ctx.args.positional[1].text)
          : undefined;
        const md = await runGetExtractor<string>(
          ctx,
          t,
          EXTRACT_MARKDOWN_JS,
          [],
          async () => {
            const page = await ctx.page();
            const res = t
              ? await (
                  await resolveOne(page, t, actionTimeout)
                ).evaluate(
                  (el) => {
                    const SKIP = new Set([
                      "SCRIPT",
                      "STYLE",
                      "NOSCRIPT",
                      "TEMPLATE",
                      "SVG",
                      "PATH",
                      "CANVAS",
                      "IFRAME",
                      "OBJECT",
                      "EMBED",
                      "NAV",
                      "FOOTER",
                      "ASIDE",
                    ]);
                    const norm = (s: string) => s.replace(/[ \t\r\n]+/g, " ");
                    const abs = (u: string) => {
                      try {
                        return new URL(u, document.baseURI).href;
                      } catch {
                        return u;
                      }
                    };
                    const walk = (node: Node, listDepth: number): string => {
                      if (node.nodeType === 3)
                        return norm(node.nodeValue || "");
                      if (node.nodeType !== 1) return "";
                      const elem = node as HTMLElement;
                      const tag = elem.tagName;
                      if (
                        SKIP.has(tag) &&
                        !(tag === "NAV" || tag === "FOOTER" || tag === "ASIDE"
                          ? elem === el
                          : true)
                      )
                        return "";
                      const s = window.getComputedStyle(elem);
                      if (
                        elem !== el &&
                        (elem.hidden ||
                          elem.getAttribute("aria-hidden") === "true" ||
                          s.display === "none" ||
                          s.visibility === "hidden")
                      )
                        return "";
                      const kids = () =>
                        Array.from(elem.childNodes)
                          .map((c) => walk(c, listDepth))
                          .join("");
                      if (/^H[1-6]$/.test(tag)) {
                        const txt = kids().trim();
                        return txt
                          ? `\n\n${"#".repeat(Number(tag[1]))} ${txt}\n\n`
                          : "";
                      }
                      if (tag === "BR") return "\n";
                      if (tag === "HR") return "\n\n---\n\n";
                      if (tag === "PRE") {
                        const code = elem.querySelector("code");
                        const lang = code
                          ? (/language-([a-z0-9_-]+)/i.exec(
                              code.className,
                            )?.[1] ?? "")
                          : "";
                        return `\n\n\`\`\`${lang}\n${((code ? code.textContent : elem.textContent) || "").replace(/\n$/, "")}\n\`\`\`\n\n`;
                      }
                      if (tag === "CODE") {
                        const txt = (elem.textContent || "").trim();
                        return txt ? `\`${txt.replace(/`/g, "\\`")}\`` : "";
                      }
                      if (tag === "A") {
                        const href = elem.getAttribute("href");
                        const txt = kids().trim();
                        if (!txt) return "";
                        return !href || /^(javascript:|#)/i.test(href)
                          ? txt
                          : `[${txt}](${abs(href)})`;
                      }
                      if (tag === "IMG") {
                        const src =
                          (elem as HTMLImageElement).currentSrc ||
                          elem.getAttribute("src") ||
                          "";
                        return src
                          ? `![${(elem.getAttribute("alt") || "").trim()}](${abs(src)})`
                          : "";
                      }
                      if (tag === "STRONG" || tag === "B") {
                        const txt = kids().trim();
                        return txt ? `**${txt}**` : "";
                      }
                      if (tag === "EM" || tag === "I") {
                        const txt = kids().trim();
                        return txt ? `*${txt}*` : "";
                      }
                      if (tag === "BLOCKQUOTE") {
                        const txt = kids().trim();
                        return txt
                          ? `\n\n${txt
                              .split(/\n+/)
                              .map((l) => `> ${l}`)
                              .join("\n")}\n\n`
                          : "";
                      }
                      if (tag === "UL" || tag === "OL") {
                        const ordered = tag === "OL";
                        let idx = 0;
                        const lines: string[] = [];
                        for (const child of Array.from(elem.children)) {
                          if (child.tagName !== "LI") continue;
                          idx++;
                          const item = Array.from(child.childNodes)
                            .map((c) => walk(c, listDepth + 1))
                            .join("")
                            .trim();
                          if (item)
                            lines.push(
                              `${"  ".repeat(listDepth)}${ordered ? `${idx}. ` : "- "}${item}`,
                            );
                        }
                        return lines.length
                          ? `\n\n${lines.join("\n")}\n\n`
                          : "";
                      }
                      if (tag === "TABLE") {
                        const rows = Array.from(elem.querySelectorAll("tr"))
                          .map((tr) =>
                            Array.from(tr.querySelectorAll("th,td")).map(
                              (cell) =>
                                walk(cell, listDepth)
                                  .trim()
                                  .replace(/\|/g, "\\|")
                                  .replace(/\n+/g, " "),
                            ),
                          )
                          .filter((r) => r.length > 0);
                        if (!rows.length) return "";
                        return `\n\n| ${rows[0]!.join(" | ")} |\n| ${rows[0]!.map(() => "---").join(" | ")} |\n${rows
                          .slice(1)
                          .map((r) => `| ${r.join(" | ")} |`)
                          .join("\n")}\n\n`;
                      }
                      if (
                        [
                          "P",
                          "DIV",
                          "SECTION",
                          "ARTICLE",
                          "MAIN",
                          "HEADER",
                          "TR",
                        ].includes(tag)
                      ) {
                        const txt = kids().trim();
                        return txt ? `\n\n${txt}\n\n` : "";
                      }
                      return kids();
                    };
                    return walk(el, 0)
                      .replace(/[ \t]+\n/g, "\n")
                      .replace(/\n{3,}/g, "\n\n")
                      .trim();
                  },
                  undefined,
                  { timeout: actionTimeout },
                )
              : ((
                  (await page.evaluate(`(${EXTRACT_MARKDOWN_JS})(null)`)) as {
                    data?: string;
                  }
                ).data ?? "");
            return res;
          },
        );
        ctx.print(
          applyOffsetAndCap(
            ctx,
            md,
            max,
            offset,
            "use a narrower target, --path <file>, or --save to export completely",
          ),
        );
        return;
      }

      if (what === "links") {
        const t = ctx.args.positional[1]
          ? parseTarget(ctx.args.positional[1].text)
          : undefined;
        const maxLinks = limit ?? 500;
        const links = await runGetExtractor<
          Array<{ text: string; href: string }>
        >(ctx, t, EXTRACT_LINKS_JS, [maxLinks], async () => {
          const page = await ctx.page();
          if (t) {
            return (await resolveOne(page, t, actionTimeout)).evaluate(
              (el, capCount) => {
                const seen = new Set<string>();
                const out: Array<{ text: string; href: string }> = [];
                for (const a of Array.from(el.querySelectorAll("a[href]"))) {
                  const raw = a.getAttribute("href") || "";
                  if (!raw || /^javascript:/i.test(raw)) continue;
                  let href = raw;
                  try {
                    href = new URL(raw, document.baseURI).href;
                  } catch {}
                  const text = (
                    (a as HTMLElement).innerText ||
                    a.textContent ||
                    a.getAttribute("aria-label") ||
                    a.getAttribute("title") ||
                    ""
                  )
                    .replace(/\s+/g, " ")
                    .trim();
                  const key = `${href}\0${text}`;
                  if (seen.has(key)) continue;
                  seen.add(key);
                  out.push({ text, href });
                  if (out.length >= capCount) break;
                }
                return out;
              },
              maxLinks,
              { timeout: actionTimeout },
            );
          }
          const res = (await page.evaluate(
            `(${EXTRACT_LINKS_JS})(null, ${maxLinks})`,
          )) as { data?: Array<{ text: string; href: string }> };
          return res.data ?? [];
        });
        ctx.setMeta?.({ itemCount: links.length });
        ctx.print(
          applyOffsetAndCap(
            ctx,
            compactJson(links),
            max,
            offset,
            "narrow with a target or --limit <N>, or use --path <file> / --save to export completely",
          ),
        );
        return;
      }

      if (what === "meta") {
        const meta = await runGetExtractor<Record<string, unknown>>(
          ctx,
          undefined,
          EXTRACT_META_JS,
          [],
          async () => {
            const page = await ctx.page();
            const res = (await page.evaluate(`(${EXTRACT_META_JS})()`)) as {
              data?: Record<string, unknown>;
            };
            return res.data ?? {};
          },
        );
        ctx.print(
          applyOffsetAndCap(
            ctx,
            compactJson(meta),
            max,
            offset,
            "use --path <file> / --save to export completely",
          ),
        );
        return;
      }

      if (await tryNativeGet(ctx, what, max, offset, actionTimeout, limit)) {
        return;
      }

      const page = await ctx.page();
      if (what === "url") return ctx.print(page.url());
      if (what === "title") return ctx.print(await page.title());
      if (what === "count") {
        return ctx.print(
          String(await toLocator(page, target(ctx.args, 1)).count()),
        );
      }

      if (allFlag) {
        const maxItems = limit ?? 200;
        const name =
          what === "attr" ? positional(ctx.args, 1, "<name>") : undefined;
        const t = target(ctx.args, what === "attr" ? 2 : 1);
        const outer = !!ctx.args.flags.outer;
        const locator = toLocator(page, t);
        // Single CDP round-trip via `evaluateAll` instead of N sequential `locator.nth(i)` calls
        const evaluated = (await locator.evaluateAll(
          (els, cfg) => {
            const total = els.length;
            const sliced = els.slice(0, cfg.maxItems);
            const items = sliced.map((el) => {
              if (cfg.what === "text") {
                return ((el as HTMLElement).innerText ?? el.textContent ?? "")
                  .replace(/\n{3,}/g, "\n\n")
                  .trim();
              }
              if (cfg.what === "html") {
                return cfg.outer ? el.outerHTML : el.innerHTML;
              }
              if (cfg.what === "value") {
                return "value" in el
                  ? String((el as HTMLInputElement).value ?? "")
                  : "";
              }
              if (cfg.what === "box") {
                const r = el.getBoundingClientRect();
                return r.width === 0 && r.height === 0
                  ? null
                  : { x: r.x, y: r.y, width: r.width, height: r.height };
              }
              if (cfg.what === "attr") {
                return cfg.name ? el.getAttribute(cfg.name) : null;
              }
              return null;
            });
            return { total, items };
          },
          { what, outer, name: name ?? null, maxItems },
        )) as { total: number; items: unknown[] };
        const totalCount = evaluated.total;
        const values = evaluated.items;
        ctx.setMeta?.({ itemCount: totalCount });
        if (totalCount > values.length) {
          ctx.note(`showing ${values.length} of ${totalCount} elements`);
        }
        ctx.print(
          applyOffsetAndCap(
            ctx,
            compactJson(values),
            max,
            offset,
            "use --limit <N>, --offset <N>, --path <file>, or --save to export completely",
          ),
        );
        return;
      }

      if (what === "box") {
        const t = target(ctx.args, 1);
        const locator = await resolveOne(page, t, actionTimeout);
        const box = await locator.boundingBox({ timeout: actionTimeout });
        if (!box) throw new StepError(`${t.source} isn't visible`);
        return ctx.print(compactJson(box));
      }
      if (what === "attr") {
        const name = positional(ctx.args, 1, "<name>");
        const locator = await resolveOne(
          page,
          target(ctx.args, 2),
          actionTimeout,
        );
        const value = await locator.getAttribute(name, {
          timeout: actionTimeout,
        });
        const out = value ?? (ctx.savingToFile ? "" : "(none)");
        return ctx.print(
          applyOffsetAndCap(
            ctx,
            out,
            max,
            offset,
            "use --path <file> / --save to export completely",
          ),
        );
      }
      if (what === "value") {
        const locator = await resolveOne(
          page,
          target(ctx.args, 1),
          actionTimeout,
        );
        const value = await locator.inputValue({ timeout: actionTimeout });
        return ctx.print(
          applyOffsetAndCap(
            ctx,
            value,
            max,
            offset,
            "use --path <file> / --save to export completely",
          ),
        );
      }
      if (what === "html") {
        const t = ctx.args.positional[1]
          ? parseTarget(ctx.args.positional[1].text)
          : undefined;
        const outer = !!ctx.args.flags.outer;
        let html: string;
        if (t) {
          const locator = await resolveOne(page, t, actionTimeout);
          html = outer
            ? await locator.evaluate((el) => el.outerHTML, undefined, {
                timeout: actionTimeout,
              })
            : await locator.innerHTML({ timeout: actionTimeout });
        } else {
          html = outer
            ? await page.evaluate(() => document.documentElement.outerHTML)
            : await page.locator("body").innerHTML({ timeout: actionTimeout });
        }
        return ctx.print(
          applyOffsetAndCap(
            ctx,
            html,
            max,
            offset,
            "use a narrower target, --path <file>, or --save to export the complete HTML",
          ),
        );
      }
      if (what === "text") {
        const t = ctx.args.positional[1]
          ? parseTarget(ctx.args.positional[1].text)
          : undefined;
        const locator = t
          ? await resolveOne(page, t, actionTimeout)
          : page.locator("body");
        const text = (await locator.innerText({ timeout: actionTimeout }))
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        return ctx.print(
          applyOffsetAndCap(
            ctx,
            text,
            max,
            offset,
            'use a narrower target, `find "<text>"`, --path <file>, or --save to export the complete text',
          ),
        );
      }
    },
  },
  {
    name: "screenshot",
    reads: true,
    usage:
      "screenshot [<target>] [--full] [--path <file>] [--format png|jpeg|webp] [--quality <1-100>] [--scale <0.1-2>] [--max-side <px>] [--full-res] [--timeout <ms>] [--no-settle] [--keep-sticky]",
    help: "Captures the viewport, an element, or the full page with background compositor wakeup, bounded render stabilization (--no-settle to skip), and lossless tiled stitching for tall pages (>8192 physical px, hiding fixed/sticky overlays after tile 1 unless --keep-sticky). --path preserves full native resolution by default (no forced 1568px shrink); inline captures keep a readable cap unless --full-res or --max-side is set. Dynamic timeout up to 90s (--timeout up to 120000 ms). Active viewport captures use zero-CDP native capture first in auto/native mode.",
    flags: {
      full: false,
      path: true,
      format: true,
      quality: true,
      scale: true,
      "max-side": true,
      "full-res": false,
      timeout: true,
      "no-settle": false,
      "keep-sticky": false,
    },
    maxArgs: 1,
    timeoutMs: screenshotStepTimeoutMs,
    run: runScreenshotCommand,
  },
  {
    name: "pdf",
    usage: "pdf [<path>] [--landscape]   # saves the page as a PDF",
    help: "Prints the page to a PDF, as Chrome's Save as PDF does (print styles, backgrounds, the page size the page's CSS sets), and saves it to <path> (or --path), overwriting an existing file. Without <path>, it saves <page title>.pdf in your MCP root (or working directory), adding (1), (2)… rather than overwrite. Paths: absolute, under ~, or relative to your MCP root.",
    flags: { landscape: false, path: true },
    maxArgs: 1,
    timeoutMs: () => TIMEOUT_MAX_MS,
    run: pdf,
  },
  {
    name: "download",
    usage:
      "download <url>|<target> [--path <file>] [--timeout <ms>]   # fetches a file as the page would",
    help: `Fetches a file in the page, as its own scripts would (its cookies; another site's file needs CORS), and saves it. Takes a URL (absolute, or relative to the page: /, ./, ../, ?) or a link, image or media element (a ref or locator), whose href or src it fetches. Up to ${DOWNLOAD_MAX_BYTES / 1024 / 1024} MB. Saves to --path, overwriting an existing file, else under the server's file name, the link's download name or the URL's last segment in your MCP root (or working directory), adding (1), (2)… rather than overwrite. Doesn't click or open Chrome's downloads; for a file only a click produces, find its URL with \`requests\` or \`get attr href <target>\`.`,
    flags: { path: true, timeout: true },
    maxArgs: 1,
    timeoutMs: () => TIMEOUT_MAX_MS,
    run: download,
  },
  {
    name: "eval",
    outputFile: true,
    saveExt: (args) => (args.flags.raw ? "txt" : "json"),
    usage:
      'eval [--world isolated|main] [--max N|all] [--raw] [--pretty] [--timeout <ms>] [--path <file>|--save] "<function>" [<target>]',
    help: 'Runs JavaScript in the page (single- or multi-line) and prints the result as JSON (or raw string with `--raw`, 2-space indented JSON with `--pretty`). Supports `--world isolated|main`, `--max N|all` (up to 75,000), `--timeout <ms>`, and `--path <file>` / `--save` to export complete results without truncation. E.g. eval "() => document.documentElement.outerHTML" --raw --path page.html.',
    flags: {
      max: true,
      world: true,
      path: true,
      save: false,
      raw: false,
      pretty: false,
      timeout: true,
    },
    maxArgs: 2,
    async run(ctx) {
      const src = positional(ctx.args, 0, '"<function>"');
      const element = ctx.args.positional[1]
        ? parseTarget(ctx.args.positional[1].text)
        : undefined;
      const world = parseWorldFlag(ctx.args.flags.world);
      const raw = Boolean(ctx.args.flags.raw);
      const pretty = Boolean(ctx.args.flags.pretty);
      const max = outputCap(
        ctx.args.flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );
      const evalTimeout = timeoutFlag(ctx.args, 30_000);
      const hint =
        "use --raw for plain text/HTML strings, or --path <file> / --save to save the complete result";

      if (ctx.native?.preferred && ctx.native?.available) {
        const tabId = ctx.native.requireTabId();
        if (!element) {
          try {
            const { value } = await ctx.native.executeScript(tabId, {
              code: src,
              world: world ?? "MAIN",
              timeoutMs: evalTimeout,
            });
            printCapped(
              ctx,
              formatEvalOutput(value, {
                raw,
                pretty,
                savingToFile: Boolean(ctx.savingToFile),
              }),
              max,
              hint,
            );
            return;
          } catch (error) {
            if (ctx.native.strict || !isNativeFallbackError(error)) {
              throw error;
            }
          }
        } else if (element.kind === "css") {
          try {
            const wrapped = `async (__sel) => {
              const __els = document.querySelectorAll(__sel);
              if (__els.length === 0) return { __bmcpStatus: "missing" };
              if (__els.length > 1) return { __bmcpStatus: "multiple", count: __els.length };
              const __fn = (${src}\n);
              const __val = typeof __fn === "function" ? await __fn(__els[0]) : __fn;
              return { __bmcpStatus: "ok", value: __val };
            }`;
            const { value } = await ctx.native.executeScript(tabId, {
              code: wrapped,
              args: [element.selector],
              world: world ?? "MAIN",
              timeoutMs: evalTimeout,
            });
            const outcome = value as {
              __bmcpStatus?: string;
              count?: number;
              value?: unknown;
            };
            if (outcome?.__bmcpStatus === "ok") {
              printCapped(
                ctx,
                formatEvalOutput(outcome.value, {
                  raw,
                  pretty,
                  savingToFile: Boolean(ctx.savingToFile),
                }),
                max,
                hint,
              );
              return;
            }
            if (outcome?.__bmcpStatus === "multiple") {
              throw new StepError(
                `${element.source} matched ${outcome.count} elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)`,
              );
            }
            if (ctx.native.strict) {
              throw new StepError(`Nothing matches ${element.source}`);
            }
          } catch (error) {
            if (error instanceof StepError) throw error;
            if (ctx.native.strict || !isNativeFallbackError(error)) {
              throw error;
            }
          }
        }
      }

      const page = await ctx.page();
      const cdp = world === "ISOLATED" ? await ctx.internalCdp() : undefined;
      const evalPromise = evaluateInPage(page, src, element, { world, cdp });
      evalPromise.catch(() => {});
      let evalTimer: NodeJS.Timeout | undefined;
      let onAbort: (() => void) | undefined;
      const result = await Promise.race([
        evalPromise,
        new Promise<never>((_, reject) => {
          evalTimer = setTimeout(
            () =>
              reject(new StepError(`eval timed out after ${evalTimeout} ms`)),
            evalTimeout,
          );
          evalTimer.unref?.();
          if (ctx.signal) {
            if (ctx.signal.aborted) {
              reject(new StepError("eval aborted"));
              return;
            }
            onAbort = () => reject(new StepError("eval aborted"));
            ctx.signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]).finally(() => {
        if (evalTimer) clearTimeout(evalTimer);
        if (onAbort) ctx.signal?.removeEventListener("abort", onAbort);
      });
      printCapped(
        ctx,
        formatEvalOutput(result, {
          raw,
          pretty,
          savingToFile: Boolean(ctx.savingToFile),
        }),
        max,
        hint,
      );
    },
  },
  {
    name: "console",
    reads: true,
    outputFile: true,
    saveExt: (args) =>
      typeof args.flags.format === "string" &&
      args.flags.format.toLowerCase() === "json"
        ? "json"
        : "txt",
    usage:
      'console [--errors] [--level <error|warn|info|log>] [--filter "<text>"] [--format text|json] [--clear] [--max N|all] [--path <file>|--save]',
    help: "Prints the tab's console messages and uncaught errors with their stacks (the last 500 of each), newest last. --errors keeps console errors and uncaught errors only; --level and --filter narrow entries; --clear empties the buffer; --path or --save exports the complete log.",
    flags: {
      errors: false,
      filter: true,
      level: true,
      format: true,
      clear: false,
      max: true,
      path: true,
      save: false,
    },
    async run(ctx) {
      const tab = await ctx.tab();
      const attachWarning = ctx.consumeAttachWarning?.();
      if (attachWarning) ctx.note(attachWarning);

      const format = parseFormatFlag(ctx.args.flags.format);
      if (ctx.args.flags.filter === true) {
        throw new StepError("--filter takes a search string");
      }
      const filter =
        typeof ctx.args.flags.filter === "string"
          ? ctx.args.flags.filter.toLowerCase()
          : undefined;
      if (ctx.args.flags.level === true) {
        throw new StepError(
          "--level takes error, warn, info, log, debug, or uncaught",
        );
      }
      const levels =
        typeof ctx.args.flags.level === "string"
          ? new Set(
              ctx.args.flags.level
                .split(",")
                .map((l) => l.trim().toLowerCase())
                .filter(Boolean)
                .map((l) => (l === "warn" ? "warning" : l)),
            )
          : undefined;
      const shouldClear = Boolean(ctx.args.flags.clear);
      const hasQueryFlags =
        Boolean(ctx.args.flags.errors) ||
        filter !== undefined ||
        levels !== undefined ||
        ctx.args.flags.format !== undefined ||
        Boolean(ctx.savingToFile);

      if (shouldClear && !hasQueryFlags) {
        const cleared = tab.console.length + tab.uncaught.length;
        tab.console.length = 0;
        tab.uncaught.length = 0;
        ctx.setMeta?.({ itemCount: cleared });
        ctx.note(
          `cleared ${cleared} console message${cleared === 1 ? "" : "s"}`,
        );
        return;
      }

      const entries = [...tab.console, ...tab.uncaught]
        .filter((entry) => {
          if (
            ctx.args.flags.errors &&
            entry.type !== "error" &&
            entry.type !== "uncaught"
          ) {
            return false;
          }
          if (levels && !levels.has(entry.type.toLowerCase())) {
            return false;
          }
          if (filter) {
            const hay = `${entry.text} ${entry.location ?? ""}`.toLowerCase();
            if (!hay.includes(filter)) return false;
          }
          return true;
        })
        .sort((a, b) => a.seq - b.seq);

      if (shouldClear) {
        const clearConsole = () => {
          const cleared = tab.console.length + tab.uncaught.length;
          tab.console.length = 0;
          tab.uncaught.length = 0;
          ctx.note(
            `cleared ${cleared} console message${cleared === 1 ? "" : "s"}`,
          );
        };
        if (ctx.onAfterOutput) ctx.onAfterOutput(clearConsole);
        else clearConsole();
      }

      ctx.setMeta?.({ itemCount: entries.length });
      if (!entries.length) {
        ctx.print(
          ctx.savingToFile ? (format === "json" ? "[]" : "") : "(no messages)",
        );
        return;
      }

      const max = outputCap(
        ctx.args.flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );
      const hint =
        "add --filter, --level, raise --max all (up to 75,000), or use --path <file> / --save to export completely";
      if (format === "json") {
        const payload = entries.map((entry) => ({
          seq: entry.seq,
          type: entry.type,
          text: entry.text,
          ...(entry.location ? { location: entry.location } : {}),
          ...(entry.timestamp !== undefined
            ? { timestamp: entry.timestamp }
            : {}),
        }));
        printCapped(ctx, compactJson(payload), max, hint, false);
        return;
      }

      const lines = entries.map(
        (entry) =>
          `[${entry.type}] ${entry.text}${entry.location ? ` (${entry.location})` : ""}`,
      );
      printCapped(ctx, lines.join("\n"), max, hint, true);
    },
  },
  {
    name: "requests",
    reads: true,
    outputFile: true,
    saveExt: (args) =>
      typeof args.flags.format === "string" &&
      args.flags.format.toLowerCase() === "json"
        ? "json"
        : "txt",
    usage:
      'requests [--arm] [--static] [--filter "<text>"] [--method <GET|POST>] [--status <code|4xx|failed>] [--type <xhr,fetch>] [--format text|json] [--clear] [--max N|all] [--path <file>|--save]',
    help: "Lists the tab's requests (the last 500): #id, method, status, URL. Pass --arm to enable zero-CDP passive network capture (works without attaching Chrome debugger). Images, scripts, styles and fonts only with --static. Filter with --filter, --method, --status, or --type; --clear empties the buffer; --path or --save exports completely.",
    flags: {
      arm: false,
      static: false,
      filter: true,
      method: true,
      status: true,
      type: true,
      format: true,
      clear: false,
      max: true,
      path: true,
      save: false,
    },
    async run(ctx) {
      const format = parseFormatFlag(ctx.args.flags.format);
      if (ctx.args.flags.filter === true) {
        throw new StepError("--filter takes a URL substring");
      }
      const filter =
        typeof ctx.args.flags.filter === "string"
          ? ctx.args.flags.filter.toLowerCase()
          : undefined;
      if (ctx.args.flags.method === true) {
        throw new StepError("--method takes GET, POST, etc.");
      }
      const methods =
        typeof ctx.args.flags.method === "string"
          ? new Set(
              ctx.args.flags.method
                .split(",")
                .map((m) => m.trim().toUpperCase())
                .filter(Boolean),
            )
          : undefined;
      if (ctx.args.flags.status === true) {
        throw new StepError(
          "--status takes a code, range (4xx/5xx), >=400, failed, or pending",
        );
      }
      const statusExpr =
        typeof ctx.args.flags.status === "string"
          ? ctx.args.flags.status
          : undefined;
      if (statusExpr !== undefined) {
        matchesStatusFilter(statusExpr, 200, undefined);
      }
      if (ctx.args.flags.type === true) {
        throw new StepError(
          "--type takes comma-separated types like xhr,fetch",
        );
      }
      const types =
        typeof ctx.args.flags.type === "string"
          ? new Set(
              ctx.args.flags.type
                .split(",")
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean),
            )
          : undefined;

      const shouldArm = Boolean(ctx.args.flags.arm);
      const shouldClear = Boolean(ctx.args.flags.clear);
      const hasQueryFlags =
        Boolean(ctx.args.flags.static) ||
        filter !== undefined ||
        methods !== undefined ||
        statusExpr !== undefined ||
        types !== undefined ||
        ctx.args.flags.format !== undefined ||
        Boolean(ctx.savingToFile);

      // Zero-CDP native passive network capture (`--arm`, strict `native` mode, or non-CDP tabs with armed captures)
      if (
        ctx.native?.preferred &&
        ctx.native?.available &&
        typeof ctx.native.netRead === "function" &&
        (shouldArm || ctx.native.strict || !ctx.isCdpAttached?.())
      ) {
        const tabId = ctx.native.requireTabId();
        try {
          if (shouldArm && typeof ctx.native.netArm === "function") {
            const pattern =
              typeof ctx.args.flags.filter === "string"
                ? ctx.args.flags.filter
                : undefined;
            await ctx.native.netArm(tabId, {
              urlPatterns: pattern ? [pattern] : ["*"],
            });
            ctx.note(
              `armed zero-CDP network capture${pattern ? ` (${pattern})` : ""}`,
            );
            return;
          }
          if (
            shouldClear &&
            !hasQueryFlags &&
            typeof ctx.native.netClear === "function"
          ) {
            const cleared = await ctx.native.netClear(tabId);
            ctx.setMeta?.({ itemCount: cleared.cleared });
            ctx.note(
              `cleared ${cleared.cleared} native captured request${cleared.cleared === 1 ? "" : "s"}`,
            );
            return;
          }
          const nativeRes = await ctx.native.netRead(
            tabId,
            filter ? { pattern: filter } : undefined,
          );
          if (nativeRes.entries.length > 0 || ctx.native.strict) {
            const matched = nativeRes.entries
              .map((entry, idx) => ({ id: entry.index || idx + 1, entry }))
              .filter(({ entry }) => {
                if (
                  methods &&
                  !methods.has((entry.method ?? "GET").toUpperCase())
                ) {
                  return false;
                }
                if (filter && !entry.url.toLowerCase().includes(filter)) {
                  return false;
                }
                if (
                  statusExpr &&
                  !matchesStatusFilter(statusExpr, entry.status, undefined)
                ) {
                  return false;
                }
                return true;
              });
            if (shouldClear && typeof ctx.native.netClear === "function") {
              const clearNative = () => {
                void ctx.native.netClear?.(tabId).catch(() => {});
              };
              if (ctx.onAfterOutput) ctx.onAfterOutput(clearNative);
              else clearNative();
            }
            ctx.setMeta?.({ itemCount: matched.length });
            if (!matched.length) {
              ctx.print(
                ctx.savingToFile
                  ? format === "json"
                    ? "[]"
                    : ""
                  : "(no requests; run `requests --arm` to capture without CDP)",
              );
              return;
            }
            const max = outputCap(
              ctx.args.flags.max,
              ctx.savingToFile ? true : undefined,
              ctx.full,
            );
            const hint =
              "add --filter, --method, --status, raise --max all (up to 75,000), or use --path <file> / --save";
            if (format === "json") {
              const payload = matched.map(({ id, entry }) => ({
                id,
                method: entry.method,
                status: entry.status ?? null,
                url: entry.url,
                contentType: entry.contentType,
                truncated: entry.truncated,
                timestamp: entry.timestamp,
              }));
              printCapped(ctx, compactJson(payload), max, hint, false);
              return;
            }
            const lines = matched.map(({ id, entry }) => {
              return `#${id} ${entry.method} ${entry.status} ${entry.url}`;
            });
            ctx.note("zero-CDP native capture");
            printCapped(ctx, lines.join("\n"), max, hint, true);
            return;
          }
        } catch (error) {
          if (error instanceof StepError) throw error;
          if (ctx.native.strict || !isNativeFallbackError(error)) {
            throw error;
          }
        }
      }

      const tab = await ctx.tab();
      const attachWarning = ctx.consumeAttachWarning?.();
      if (attachWarning) ctx.note(attachWarning);

      if (shouldClear && !hasQueryFlags) {
        const cleared = tab.requests.length;
        tab.requests.length = 0;
        ctx.setMeta?.({ itemCount: cleared });
        ctx.note(`cleared ${cleared} request${cleared === 1 ? "" : "s"}`);
        return;
      }

      const matched = tab.requests.filter((entry) => {
        const { request, response, failure } = entry;
        const rType = (
          entry.resourceType ?? request.resourceType()
        ).toLowerCase();
        if (!ctx.args.flags.static && !types && STATIC_TYPES.has(rType)) {
          return false;
        }
        if (types && !types.has(rType)) return false;
        if (methods && !methods.has(request.method().toUpperCase())) {
          return false;
        }
        if (filter && !request.url().toLowerCase().includes(filter)) {
          return false;
        }
        if (
          statusExpr &&
          !matchesStatusFilter(statusExpr, response?.status(), failure)
        ) {
          return false;
        }
        return true;
      });

      if (shouldClear) {
        const clearRequests = () => {
          const cleared = tab.requests.length;
          tab.requests.length = 0;
          ctx.note(`cleared ${cleared} request${cleared === 1 ? "" : "s"}`);
        };
        if (ctx.onAfterOutput) ctx.onAfterOutput(clearRequests);
        else clearRequests();
      }

      ctx.setMeta?.({ itemCount: matched.length });
      if (!matched.length) {
        ctx.print(
          ctx.savingToFile ? (format === "json" ? "[]" : "") : "(no requests)",
        );
        return;
      }

      const max = outputCap(
        ctx.args.flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );
      const hint =
        "add --filter, --method, --status, or --type, raise --max all (up to 75,000), or use --path <file> / --save to export completely";

      if (format === "json") {
        const payload = matched.map((entry) => ({
          id: entry.id,
          method: entry.request.method(),
          status: entry.response?.status() ?? null,
          statusText: entry.response?.statusText() ?? undefined,
          url: entry.request.url(),
          resourceType: entry.resourceType ?? entry.request.resourceType(),
          ...(entry.failure ? { failure: entry.failure } : {}),
          ...(entry.startedAt !== undefined
            ? { startedAt: entry.startedAt }
            : {}),
          ...(entry.durationMs !== undefined
            ? { durationMs: entry.durationMs }
            : {}),
        }));
        printCapped(ctx, compactJson(payload), max, hint, false);
        return;
      }

      const lines = matched.map(
        ({ id, request, response, failure, durationMs }) => {
          const status = response ? response.status() : (failure ?? "pending");
          const timing =
            durationMs !== undefined ? ` (${Math.round(durationMs)}ms)` : "";
          return `#${id} ${request.method()} ${status} ${request.url()}${timing}`;
        },
      );
      printCapped(ctx, lines.join("\n"), max, hint, true);
    },
  },
  {
    name: "request",
    reads: true,
    outputFile: true,
    saveExt: (args) =>
      typeof args.flags.format === "string" &&
      args.flags.format.toLowerCase() === "json"
        ? "json"
        : "txt",
    usage:
      "request <id> [--body] [--body-only] [--format text|json] [--timeout <ms>] [--max N|all] [--path <file>|--save]",
    help: "Shows a request's headers, post data, redirect chain, and response headers; --body adds the response body, --body-only prints or saves ONLY the decoded body (great for `--body-only --path resp.json`). --path or --save exports the complete content.",
    flags: {
      body: false,
      "body-only": false,
      format: true,
      timeout: true,
      max: true,
      path: true,
      save: false,
    },
    maxArgs: 1,
    async run(ctx) {
      const id = Number(positional(ctx.args, 0, "<id>").replace(/^#/, ""));
      const bodyOnly = Boolean(ctx.args.flags["body-only"]);
      const wantBody = Boolean(ctx.args.flags.body) || bodyOnly;
      const format = parseFormatFlag(ctx.args.flags.format);
      const max = outputCap(
        ctx.args.flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );
      const hint =
        "use --body-only --path <file> or --save to export the complete response body";

      // Zero-CDP native captured request lookup when CDP isn't attached or in strict native mode
      if (
        ctx.native?.preferred &&
        ctx.native?.available &&
        typeof ctx.native.netRead === "function" &&
        (ctx.native.strict || !ctx.isCdpAttached?.())
      ) {
        const tabId = ctx.native.requireTabId();
        try {
          const nativeRes = await ctx.native.netRead(tabId);
          const nativeEntry =
            Number.isInteger(id) && id >= 1
              ? (nativeRes.entries.find((e) => e.index === id) ??
                nativeRes.entries[id - 1])
              : undefined;
          if (nativeEntry) {
            if (bodyOnly) {
              const body = nativeEntry.body ?? "";
              printCapped(ctx, body, max, hint, false);
              return;
            }
            if (format === "json") {
              printCapped(
                ctx,
                compactJson({ id, ...nativeEntry }),
                max,
                hint,
                false,
              );
              return;
            }
            const lines = [
              `${nativeEntry.method} ${nativeEntry.url}`,
              `Status: ${nativeEntry.status}${nativeEntry.contentType ? `  Type: ${nativeEntry.contentType}` : ""}`,
              ...(wantBody && nativeEntry.body !== undefined
                ? ["Body:", nativeEntry.body]
                : []),
            ];
            ctx.note("zero-CDP native capture");
            printCapped(ctx, lines.join("\n"), max, hint, false);
            return;
          }
          if (ctx.native.strict) {
            throw new StepError(
              `No native captured request #${id}. Run \`requests --arm\` and \`requests\` first`,
            );
          }
        } catch (error) {
          if (error instanceof StepError) throw error;
          if (ctx.native.strict || !isNativeFallbackError(error)) {
            throw error;
          }
        }
      }

      const tab = await ctx.tab();
      const attachWarning = ctx.consumeAttachWarning?.();
      if (attachWarning) ctx.note(attachWarning);

      const entry = tab.requests.find((item) => item.id === id);
      if (!entry) {
        throw new StepError(
          attachWarning
            ? `No request #${id} (${attachWarning})`
            : `No request #${id}. Run \`requests\` to list captured requests`,
        );
      }

      const bodyTimeout = timeoutFlag(ctx.args, BODY_TIMEOUT_MS);

      const { request, response, failure } = entry;
      let bodyText: string | undefined;
      let bodyNote: string | undefined;

      if (wantBody && response) {
        const type = (await response.headerValue("content-type")) ?? "";
        let timer: NodeJS.Timeout | undefined;
        let readResult:
          | { kind: "ok"; buffer: Buffer }
          | { kind: "timeout" }
          | { kind: "error"; message: string };
        try {
          readResult = await Promise.race([
            response
              .body()
              .then((buffer) => ({ kind: "ok" as const, buffer }))
              .catch((error: unknown) => ({
                kind: "error" as const,
                message: error instanceof Error ? error.message : String(error),
              })),
            new Promise<{ kind: "timeout" }>((resolve) => {
              timer = setTimeout(
                () => resolve({ kind: "timeout" }),
                bodyTimeout,
              );
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }

        if (readResult.kind === "timeout") {
          bodyNote = `(timed out after ${bodyTimeout} ms; retry with --timeout <ms>)`;
        } else if (readResult.kind === "error") {
          const evicted =
            /evicted|No data found|No resource with given identifier|resource was discarded/i.test(
              readResult.message,
            );
          bodyNote = evicted
            ? "(evicted by browser; reload and inspect again)"
            : `(not available: ${readResult.message.split("\n")[0]})`;
        } else if (readResult.buffer.length === 0) {
          bodyText = "";
          bodyNote = "(empty, 0 bytes)";
        } else if (
          TEXT_MIME_RE.test(type) ||
          (!type.trim() && looksLikeTextBuffer(readResult.buffer))
        ) {
          bodyText = readResult.buffer.toString("utf8");
        } else {
          bodyNote = `(${type || "binary"}, ${readResult.buffer.length} bytes)`;
        }
      } else if (wantBody && !response) {
        bodyNote = failure
          ? `(request failed: ${failure})`
          : "(pending, no response yet)";
      }

      if (bodyOnly) {
        if (bodyText !== undefined) {
          printCapped(ctx, bodyText, max, hint, false);
          return;
        }
        if (ctx.savingToFile) {
          ctx.note(`no text body available ${bodyNote ?? ""}`.trim());
          ctx.print("");
          return;
        }
        ctx.print(`Body: ${bodyNote ?? "(not available)"}`);
        return;
      }

      const reqHeaders = await request.allHeaders();
      const postData = request.postData();
      const resHeaders = response ? await response.allHeaders() : undefined;
      const redirects = extractRedirectChain(request);
      const resourceType = entry.resourceType ?? request.resourceType();

      if (format === "json") {
        const payload = {
          id: entry.id,
          method: request.method(),
          url: request.url(),
          resourceType,
          ...(redirects.length ? { redirects } : {}),
          ...(entry.durationMs !== undefined
            ? { durationMs: entry.durationMs }
            : {}),
          requestHeaders: reqHeaders,
          ...(postData ? { postData } : {}),
          ...(failure ? { failure } : {}),
          ...(response
            ? {
                status: response.status(),
                statusText: response.statusText(),
                responseHeaders: resHeaders,
              }
            : {}),
          ...(wantBody
            ? {
                ...(bodyText !== undefined ? { body: bodyText } : {}),
                ...(bodyNote ? { bodyNote } : {}),
              }
            : {}),
        };
        printCapped(ctx, compactJson(payload), max, hint, false);
        return;
      }

      const fmtHeaders = (h: Record<string, string>) =>
        Object.entries(h)
          .map(([name, value]) => `  ${name}: ${value}`)
          .join("\n");
      const lines = [
        `${request.method()} ${request.url()}`,
        `Type: ${resourceType}${entry.durationMs !== undefined ? `  Duration: ${Math.round(entry.durationMs)}ms` : ""}`,
      ];
      if (redirects.length) {
        lines.push(`Redirects: ${redirects.join(" -> ")} -> ${request.url()}`);
      }
      lines.push("Request headers:", fmtHeaders(reqHeaders));
      if (postData) lines.push("Post data:", postData);
      if (failure) lines.push(`Failed: ${failure}`);
      if (response && resHeaders) {
        lines.push(
          `Status: ${response.status()} ${response.statusText()}`,
          "Response headers:",
          fmtHeaders(resHeaders),
        );
      }
      if (wantBody) {
        if (bodyText !== undefined && bodyText.length > 0) {
          lines.push("Body:", bodyText);
        } else {
          lines.push(`Body: ${bodyNote ?? "(not available)"}`);
        }
      }
      printCapped(ctx, lines.join("\n"), max, hint, false);
    },
  },
];
