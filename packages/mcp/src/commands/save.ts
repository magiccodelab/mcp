/**
 * `pdf` and `download`: files the agent saves from the page, written through the session's `io` like `screenshot --path`.
 *
 * `pdf` prints the page with `Page.printToPDF` on the engine's own CDP session. `download` fetches the URL inside the page, so it gets the page's cookies and CORS applies as for the page's own scripts, and nothing reaches beyond what the page itself could fetch (no `chrome.downloads`, no `Network.loadNetworkResource`, which the extension refuses).
 */
import type { Locator, Page } from "playwright-core";

import { ACTION_TIMEOUT_MS, resolveOne } from "@/commands/actions";
import type { StepContext } from "@/commands/commands";
import { isNativeFallbackError, timeoutFlag } from "@/commands/handlers/shared";
import { StepError } from "@/commands/output";
import { parseTarget } from "@/commands/targets";
import { TIMEOUT_MAX_MS } from "@/commands/types";

/** The largest file `download` fetches. Its bytes cross CDP and the relay as one base64 string, which stays well under Chrome's 64 MiB message limit */
export const DOWNLOAD_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;

const EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/json": ".json",
  "application/zip": ".zip",
  "text/csv": ".csv",
  "text/plain": ".txt",
  "text/html": ".html",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;
}

/** Names Windows reserves for devices, with or without an extension */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** A file name from a page, URL or header, made safe to save: no directories, no leading or trailing dots, no characters or device names file systems refuse */
export function safeFileName(name: string, fallback: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  const cleaned = base
    // oxlint-disable-next-line no-control-regex -- control characters are what this removes
    .replace(/[\u0000-\u001f<>:"|?*]/g, "_")
    .replace(/^[.\s]+/, "")
    .slice(0, 120)
    .replace(/[.\s]+$/, "");
  if (!cleaned) return fallback;
  return RESERVED.test(cleaned) ? `_${cleaned}` : cleaned;
}

/** The file name in a `Content-Disposition` header (`filename*=UTF-8''…` first) */
export function dispositionFileName(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ""));
    } catch {}
  }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(header);
  return plain ? (plain[2] ?? plain[1]).trim() : null;
}

/** Adds the extension for the MIME type when the name has none */
function withExtension(name: string, mimeType: string): string {
  if (/\.[a-z0-9]{1,8}$/i.test(name)) return name;
  return name + (EXTENSIONS[mimeType.split(";")[0].trim().toLowerCase()] ?? "");
}

/**
 * Saves `data` under `path` when the agent gave one (overwriting it, as `screenshot --path` does), else under `name` relative to the MCP root, adding " (1)", " (2)"… rather than overwrite a file that's there, as browsers do
 */
async function save(
  ctx: StepContext,
  data: Buffer,
  path: string | undefined,
  name: string,
): Promise<string> {
  const fail = (file: string, error: unknown) =>
    new StepError(`Couldn't save ${file}: ${(error as Error).message}`);
  if (path) {
    try {
      return await ctx.io.writeFile(path, data);
    } catch (error) {
      throw fail(path, error);
    }
  }
  const dot = name.lastIndexOf(".");
  const [stem, ext] =
    dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 0; i < 100; i++) {
    const file = i === 0 ? name : `${stem} (${i})${ext}`;
    try {
      // Created only if it isn't there, so two sessions saving the same name don't overwrite each other
      return await ctx.io.writeFile(file, data, { exclusive: true });
    } catch (error) {
      if (!/EEXIST/.test((error as Error).message)) throw fail(file, error);
    }
  }
  throw new StepError(`Too many files named like ${name}: pass a <path>`);
}

function pathArg(value: string | true | undefined): string | undefined {
  if (value === true) throw new StepError("--path takes a file path");
  return value;
}

export async function pdf(ctx: StepContext): Promise<void> {
  if (ctx.signal?.aborted) throw new StepError("PDF export aborted");
  const page = await ctx.page();
  const cdp = await ctx.internalCdp();
  const printPromise = cdp.send("Page.printToPDF", {
    printBackground: true,
    landscape: !!ctx.args.flags.landscape,
    preferCSSPageSize: true,
  });
  printPromise.catch(() => {});
  let onAbort: (() => void) | undefined;
  const { data } = await (ctx.signal
    ? Promise.race([
        printPromise,
        new Promise<never>((_, reject) => {
          if (ctx.signal!.aborted) {
            reject(new StepError("PDF export aborted"));
            return;
          }
          onAbort = () => reject(new StepError("PDF export aborted"));
          ctx.signal!.addEventListener("abort", onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) ctx.signal?.removeEventListener("abort", onAbort);
      })
    : printPromise);
  const buffer = Buffer.from(data, "base64");
  const title = await page.title().catch(() => "");
  const saved = await save(
    ctx,
    buffer,
    ctx.args.positional[0]?.text ?? pathArg(ctx.args.flags.path),
    `${safeFileName(title.replace(/\s+/g, " "), "page")}.pdf`,
  );
  const pages = buffer.toString("latin1").match(/\/Type\s*\/Page(?![a-zA-Z])/g);
  ctx.note(
    `${pages ? `${pages.length} page${pages.length === 1 ? "" : "s"}, ` : ""}${formatBytes(buffer.length)}, saved to ${saved}`,
  );
}

/** `download`'s argument is a URL when it has a scheme `fetch` takes (not `a:` of a CSS selector like `a:nth-child(2)`) or starts like a relative URL; anything else is a target */
export function isUrlArgument(text: string): boolean {
  return /^(https?:\/\/|blob:|data:|\/|\.\.?\/|\?)/i.test(text);
}

type Fetched =
  | {
      ok: true;
      base64: string;
      size: number;
      type: string;
      disposition: string | null;
      url: string;
    }
  | { ok: false; reason: "fetch"; message: string; url: string }
  | { ok: false; reason: "timeout"; url: string }
  | { ok: false; reason: "status"; status: number; text: string; url: string }
  | { ok: false; reason: "size"; size: number; url: string };

type FetchArgs = { url: string; max: number; timeoutMs: number };

/**
 * Fetches in the page, as its own scripts would, reading at most `max` bytes. For a target, it runs in the target's frame (an iframe's file is fetched as that frame would fetch it). Playwright serializes the function alone, so it takes its arguments either as `page.evaluate`'s only argument or as `locator.evaluate`'s second, after the element
 */
async function fetchInPage(
  where: Page | Locator,
  url: string,
  max: number,
  timeoutMs: number,
): Promise<Fetched> {
  const run = async (first: unknown, second?: FetchArgs): Promise<Fetched> => {
    const { url, max, timeoutMs } = (second ?? first) as FetchArgs;
    const absolute = new URL(url, document.baseURI).href;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(absolute, { signal: controller.signal });
      } catch (error) {
        if (timedOut) {
          return { ok: false, reason: "timeout", url: absolute };
        }
        return {
          ok: false,
          reason: "fetch",
          message: String((error as Error)?.message ?? error),
          url: absolute,
        };
      }
      if (!response.ok) {
        return {
          ok: false,
          reason: "status",
          status: response.status,
          text: response.statusText,
          url: response.url || absolute,
        };
      }
      const declared = Number(response.headers.get("content-length"));
      if (declared > max) {
        void response.body?.cancel();
        return { ok: false, reason: "size", size: declared, url: response.url };
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      try {
        while (reader) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > max) {
            void reader.cancel();
            return { ok: false, reason: "size", size, url: response.url };
          }
          chunks.push(value);
        }
      } catch (error) {
        if (timedOut) {
          return {
            ok: false,
            reason: "timeout",
            url: response.url || absolute,
          };
        }
        return {
          ok: false,
          reason: "fetch",
          message: String((error as Error)?.message ?? error),
          url: response.url || absolute,
        };
      }
      let binary = "";
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i += 0x8000) {
          binary += String.fromCharCode(...chunk.subarray(i, i + 0x8000));
        }
      }
      return {
        ok: true,
        base64: btoa(binary),
        size,
        type: response.headers.get("content-type") ?? "",
        disposition: response.headers.get("content-disposition"),
        url: response.url || absolute,
      };
    } finally {
      clearTimeout(timer);
    }
  };
  const args: FetchArgs = { url, max, timeoutMs };
  const evaluatePromise =
    "goto" in where
      ? where.evaluate(run, args)
      : where.evaluate(run, args, {
          timeout: Math.max(ACTION_TIMEOUT_MS, timeoutMs + 2_000),
        });
  // Absorb late rejections if fallbackTimer wins the race after the page closes or disconnects.
  evaluatePromise.catch(() => {});
  let fallbackTimer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      evaluatePromise,
      new Promise<Fetched>((resolve) => {
        fallbackTimer = setTimeout(
          () => resolve({ ok: false, reason: "timeout", url }),
          timeoutMs + 2_000,
        );
        fallbackTimer.unref?.();
      }),
    ]);
  } finally {
    if (fallbackTimer) clearTimeout(fallbackTimer);
  }
}

/** The URL a link or media element points at, and a link's `download` name */
async function targetUrl(
  page: Page,
  text: string,
): Promise<{ url: string; name: string | null; locator: Locator }> {
  const t = parseTarget(text);
  const locator = await resolveOne(page, t);
  const found = await locator.evaluate(
    (el) => {
      const link = el.closest(
        "a[href], area[href]",
      ) as HTMLAnchorElement | null;
      if (link) return { url: link.href, name: link.getAttribute("download") };
      const media = el as HTMLImageElement & { data?: string };
      const url =
        media.currentSrc ||
        media.src ||
        (el instanceof HTMLObjectElement ? el.data : "") ||
        el.querySelector("source[src]")?.getAttribute("src") ||
        "";
      return url
        ? { url: new URL(url, document.baseURI).href, name: null }
        : null;
    },
    undefined,
    { timeout: ACTION_TIMEOUT_MS },
  );
  if (!found) {
    throw new StepError(
      `${t.source} isn't a link and has no src. Target the <a>, <img>, <video> or <object>, or pass the URL`,
    );
  }
  return { ...found, locator };
}

const NATIVE_FETCH_SCRIPT = `async (url, max, timeoutMs) => {
  const absolute = new URL(url, document.baseURI).href;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    let response;
    try {
      response = await fetch(absolute, { signal: controller.signal, credentials: "include" });
    } catch (error) {
      if (timedOut) return { ok: false, reason: "timeout", url: absolute };
      return { ok: false, reason: "fetch", message: String(error?.message ?? error), url: absolute };
    }
    if (!response.ok) {
      return { ok: false, reason: "status", status: response.status, text: response.statusText, url: response.url || absolute };
    }
    const declared = Number(response.headers.get("content-length"));
    if (declared > max) {
      void response.body?.cancel();
      return { ok: false, reason: "size", size: declared, url: response.url };
    }
    const chunks = [];
    let size = 0;
    const reader = response.body?.getReader();
    try {
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > max) {
          void reader.cancel();
          return { ok: false, reason: "size", size, url: response.url };
        }
        chunks.push(value);
      }
    } catch (error) {
      if (timedOut) return { ok: false, reason: "timeout", url: response.url || absolute };
      return { ok: false, reason: "fetch", message: String(error?.message ?? error), url: response.url || absolute };
    }
    let binary = "";
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i += 0x8000) {
        binary += String.fromCharCode(...chunk.subarray(i, i + 0x8000));
      }
    }
    return {
      ok: true,
      base64: btoa(binary),
      size,
      type: response.headers.get("content-type") ?? "",
      disposition: response.headers.get("content-disposition"),
      url: response.url || absolute,
    };
  } finally {
    clearTimeout(timer);
  }
}`;

export async function download(ctx: StepContext): Promise<void> {
  const arg = ctx.args.positional[0]?.text;
  if (!arg) throw new StepError("Missing <url> or <target>");
  const path = pathArg(ctx.args.flags.path);
  const timeoutMs = timeoutFlag(ctx.args, DEFAULT_DOWNLOAD_TIMEOUT_MS);

  let result: Fetched | null = null;
  let linkName: string | null = null;

  // Zero-CDP native download fast path for URL arguments or plain CSS targets
  const parsedTarget = isUrlArgument(arg) ? undefined : parseTarget(arg);
  if (
    ctx.native?.preferred &&
    ctx.native?.available &&
    (!parsedTarget || parsedTarget.kind === "css")
  ) {
    const tabId = ctx.native.requireTabId();
    try {
      let fetchUrl = arg;
      if (parsedTarget && parsedTarget.kind === "css") {
        const { value } = await ctx.native.executeScript(tabId, {
          world: "ISOLATED",
          args: [parsedTarget.selector],
          code: `(sel) => {
            const els = document.querySelectorAll(sel);
            if (els.length === 0) return { status: "missing" };
            if (els.length > 1) return { status: "multiple", count: els.length };
            const el = els[0];
            const link = el.closest("a[href], area[href]");
            if (link) return { status: "ok", url: link.href, name: link.getAttribute("download") };
            const url = el.currentSrc || el.src || (el instanceof HTMLObjectElement ? el.data : "") || el.querySelector("source[src]")?.getAttribute("src") || "";
            if (!url) return { status: "no-src" };
            return { status: "ok", url: new URL(url, document.baseURI).href, name: null };
          }`,
          timeoutMs: 5_000,
        });
        const resolved = value as {
          status?: string;
          count?: number;
          url?: string;
          name?: string | null;
        };
        if (resolved?.status === "multiple") {
          throw new StepError(
            `${parsedTarget.source} matched ${resolved.count} elements. Narrow the selector or use a ref`,
          );
        }
        if (resolved?.status === "no-src") {
          throw new StepError(
            `${parsedTarget.source} isn't a link and has no src. Target the <a>, <img>, <video> or <object>, or pass the URL`,
          );
        }
        if (resolved?.status === "missing") {
          if (ctx.native.strict) {
            throw new StepError(`Nothing matches ${parsedTarget.source}`);
          }
          fetchUrl = "";
        } else if (resolved?.url) {
          fetchUrl = resolved.url;
          linkName = resolved.name ?? null;
        }
      }
      if (fetchUrl) {
        const { value } = await ctx.native.executeScript(tabId, {
          world: "MAIN",
          args: [fetchUrl, DOWNLOAD_MAX_BYTES, timeoutMs],
          code: NATIVE_FETCH_SCRIPT,
          timeoutMs: timeoutMs + 2_000,
        });
        if (value && typeof value === "object" && "ok" in value) {
          result = value as Fetched;
        }
      }
    } catch (error) {
      if (error instanceof StepError) throw error;
      if (ctx.native.strict || !isNativeFallbackError(error)) {
        throw error;
      }
      result = null;
    }
  }

  if (!result) {
    const page = await ctx.page();
    const {
      url,
      name: resolvedLinkName,
      locator,
    } = isUrlArgument(arg)
      ? { url: arg, name: null, locator: undefined }
      : await targetUrl(page, arg);
    linkName = resolvedLinkName;
    result = await fetchInPage(
      locator ?? page,
      url,
      DOWNLOAD_MAX_BYTES,
      timeoutMs,
    );
  }
  if (!result.ok) {
    if (result.reason === "timeout") {
      throw new StepError(
        `Timed out after ${timeoutMs} ms fetching ${result.url}. Retry with a higher --timeout <ms> (up to ${TIMEOUT_MAX_MS}), check the real URL or auth with \`requests\` / \`request <id>\`, or use \`cdp Page.setDownloadBehavior\` for browser-managed downloads`,
      );
    }
    if (result.reason === "status") {
      throw new StepError(
        `${result.url} answered ${result.status}${result.text ? ` ${result.text}` : ""}. Check the real URL or auth headers with \`requests\` / \`request <id>\` (401/403/404 often need a signed URL or cookie), or try \`cdp Page.setDownloadBehavior\` and click the link`,
      );
    }
    if (result.reason === "size") {
      throw new StepError(
        `${result.url} is over ${formatBytes(DOWNLOAD_MAX_BYTES)}${result.size > DOWNLOAD_MAX_BYTES ? ` (${formatBytes(result.size)})` : ""}, the most download fetches. For larger files, use \`cdp Page.setDownloadBehavior\` and click the link, or inspect the URL with \`requests\``,
      );
    }
    throw new StepError(
      `The page couldn't fetch ${result.url}: ${result.message}. download fetches as the page's scripts do, so the network, the page's CSP and, for another site's file, CORS apply: to get another site's file, \`goto\` a page on that site first. You can also check the real URL/auth with \`requests\` or use \`cdp Page.setDownloadBehavior\``,
    );
  }
  const data = Buffer.from(result.base64, "base64");
  const fromUrl = /^(blob|data):/i.test(result.url)
    ? ""
    : (() => {
        try {
          return decodeURIComponent(
            new URL(result.url).pathname.split("/").pop() ?? "",
          );
        } catch {
          return "";
        }
      })();
  const name = withExtension(
    safeFileName(
      dispositionFileName(result.disposition) || linkName || fromUrl,
      "download",
    ),
    result.type,
  );
  const saved = await save(ctx, data, path, name);
  const type = result.type.split(";")[0].trim();
  ctx.note(
    `${formatBytes(data.length)}${type ? ` ${type}` : ""}, saved to ${saved}`,
  );
}
