/**
 * Cookie and Web Storage commands: `cookies` and `storage`.
 *
 * `storage` operates strictly on the current page's own origin (`window.localStorage` /
 * `window.sessionStorage`). `cookies` uses Playwright's context cookie API when allowed
 * and falls back cleanly to `document.cookie` for the current origin when the extension's
 * CDP policy blocks cross-site cookie methods.
 */
import type { Page } from "playwright-core";

import {
  isNativeFallbackError,
  normalizeUrl,
  positional,
} from "@/commands/handlers/shared";
import {
  capWithMeta,
  compactJson,
  outputCap,
  StepError,
} from "@/commands/output";
import type { CommandDef, StepContext } from "@/commands/types";

function isCdpDenied(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /doesn't allow|denied|not allowed/i.test(msg);
}

function stringFlag(
  flags: Record<string, string | true>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === "string") return val;
  }
  return undefined;
}

function boolFlag(
  flags: Record<string, string | true>,
  ...names: string[]
): boolean {
  return names.some((name) => Boolean(flags[name]));
}

function parseSameSite(value: string): "Strict" | "Lax" | "None" {
  const lower = value.toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "none") return "None";
  throw new StepError("--sameSite must be Strict, Lax, or None");
}

function parseCookieFormat(
  flag: string | true | undefined,
): "json" | "text" | "header" {
  if (flag === undefined) return "json";
  if (flag === true) throw new StepError("--format takes text, json or header");
  const lower = flag.trim().toLowerCase();
  if (lower === "json" || lower === "text" || lower === "header") return lower;
  throw new StepError("--format takes text, json or header");
}

function parseStorageFormat(
  flag: string | true | undefined,
  fallback: "json" | "text",
): "json" | "text" {
  if (flag === undefined) return fallback;
  if (flag === true) throw new StepError("--format takes text or json");
  const lower = flag.trim().toLowerCase();
  if (lower === "json" || lower === "text") return lower;
  throw new StepError("--format takes text or json");
}

function assertWebStorageUrl(url: string): void {
  if (!/^https?:/i.test(url)) {
    throw new StepError(
      `No web storage on ${url || "about:blank"}. Run \`goto <https://...>\` first`,
    );
  }
}

function assertWebStorageOrigin(page: Page): void {
  assertWebStorageUrl(page.url());
}

function sameOriginUrl(
  pageUrlStr: string,
  urlOrDomain: string,
  isDomain: boolean,
): boolean {
  try {
    const pageUrl = new URL(pageUrlStr);
    if (isDomain) {
      return (
        pageUrl.hostname === urlOrDomain ||
        pageUrl.hostname.endsWith(`.${urlOrDomain.replace(/^\./, "")}`)
      );
    }
    return new URL(urlOrDomain).origin === pageUrl.origin;
  } catch {
    return false;
  }
}

function sameOriginAsPage(
  page: Page,
  urlOrDomain: string,
  isDomain: boolean,
): boolean {
  return sameOriginUrl(page.url(), urlOrDomain, isDomain);
}

export const storageCommands: CommandDef[] = [
  {
    name: "cookies",
    outputFile: (args) => args.positional[0]?.text === "get",
    saveExt: (args) => {
      const f =
        typeof args.flags.format === "string"
          ? args.flags.format.toLowerCase()
          : "json";
      return f === "text" || f === "header" ? "txt" : "json";
    },
    usage:
      "cookies get [<url>] [--name <n>] [--format json|text|header] [--max N|all] [--path <file>|--save] | cookies set <name> <value> [--url|--domain|--path|--httpOnly|--secure|--sameSite|--expires] | cookies clear [<name>] [--url]",
    help: "Reads, sets, or clears cookies. `get` and `clear` default to the current page's URL/domain so other sites' cookies stay untouched. `get` supports `--format json|text|header` and `--path`/`--save` for large outputs.",
    flags: {
      name: true,
      url: true,
      domain: true,
      path: true,
      save: false,
      format: true,
      httpOnly: false,
      "http-only": false,
      secure: false,
      sameSite: true,
      "same-site": true,
      expires: true,
      max: true,
    },
    maxArgs: 3,
    echo: (args) => {
      const sub = args.positional[0]?.text;
      if (sub === "set") {
        const name = args.positional[1]?.text;
        return name ? `cookies set ${name}` : "cookies set";
      }
      return `cookies ${args.positional.map((t) => t.text).join(" ")}`.trim();
    },
    async run(ctx: StepContext) {
      const sub = positional(ctx.args, 0, "get, set, or clear");
      const { flags } = ctx.args;
      if (sub !== "get" && flags.save) {
        throw new StepError("--save only goes with `cookies get`");
      }
      const max = outputCap(
        flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );

      // In strict `native` mode (where CDP is forbidden), support same-origin non-httpOnly cookies via ISOLATED script
      if (ctx.native?.strict && ctx.native?.available) {
        const tabId = ctx.native.requireTabId();
        const tabInfo = await ctx.native.getTab(tabId);
        const pageUrl = tabInfo.url;
        if (sub === "get") {
          const format = parseCookieFormat(flags.format);
          const urlArg =
            ctx.args.positional[1]?.text ?? stringFlag(flags, "url");
          const nameFilter = stringFlag(flags, "name");
          if (urlArg && !sameOriginUrl(pageUrl, normalizeUrl(urlArg), false)) {
            throw new StepError(
              "Cannot read cookies for another origin in strict native mode; navigate there first or use --mode auto",
            );
          }
          const { value } = await ctx.native.executeScript(tabId, {
            world: "ISOLATED",
            args: [nameFilter ?? null],
            code: `(filter) => {
              const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
              if (!document.cookie) return [];
              return document.cookie.split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
                const eq = p.indexOf("=");
                return {
                  name: safeDecode(eq === -1 ? p : p.slice(0, eq)),
                  value: safeDecode(eq === -1 ? "" : p.slice(eq + 1)),
                };
              }).filter((c) => !filter || c.name === filter);
            }`,
          });
          const items = (Array.isArray(value) ? value : []) as Array<{
            name: string;
            value: string;
          }>;
          ctx.note("non-httpOnly cookies only (native mode)");
          ctx.setMeta?.({ itemCount: items.length });
          const rendered =
            format === "header"
              ? items.map((c) => `${c.name}=${c.value}`).join("; ")
              : format === "text"
                ? items.length
                  ? items.map((c) => `${c.name}=${c.value}`).join("\n")
                  : ctx.savingToFile
                    ? ""
                    : "(no cookies)"
                : compactJson(items);
          const capped = capWithMeta(
            rendered,
            max,
            "filter with --name <n>, or use --path <file> / --save to export completely",
          );
          if (capped.truncated) {
            ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
          }
          ctx.print(capped.text);
          return;
        }
        if (sub === "set") {
          const name = positional(ctx.args, 1, "<name>");
          const value = positional(ctx.args, 2, "<value>");
          const urlFlag = stringFlag(flags, "url");
          const domainFlag = stringFlag(flags, "domain");
          const pathFlag = stringFlag(flags, "path");
          const httpOnly = boolFlag(flags, "httpOnly", "http-only");
          const secure = boolFlag(flags, "secure");
          const sameSiteRaw = stringFlag(flags, "sameSite", "same-site");
          const sameSite = sameSiteRaw ? parseSameSite(sameSiteRaw) : undefined;
          const expiresRaw = stringFlag(flags, "expires");
          let expires: number | undefined;
          if (expiresRaw !== undefined) {
            expires = Number(expiresRaw);
            if (!Number.isFinite(expires)) {
              throw new StepError(
                "--expires must be a Unix timestamp in seconds",
              );
            }
          }
          if (httpOnly) {
            throw new StepError(
              "Cannot set --httpOnly cookies in strict native mode; use --mode auto",
            );
          }
          if (
            (urlFlag &&
              !sameOriginUrl(pageUrl, normalizeUrl(urlFlag), false)) ||
            (domainFlag && !sameOriginUrl(pageUrl, domainFlag, true))
          ) {
            throw new StepError(
              "Cannot set cookies for another origin in strict native mode; navigate there first",
            );
          }
          await ctx.native.executeScript(tabId, {
            world: "ISOLATED",
            args: [
              {
                n: name,
                v: value,
                p: pathFlag ?? "/",
                s: sameSite,
                sec: secure,
                exp: expires,
              },
            ],
            code: `({ n, v, p, s, sec, exp }) => {
              let str = encodeURIComponent(n) + "=" + encodeURIComponent(v) + "; path=" + p;
              if (exp !== undefined) str += "; expires=" + new Date(exp * 1000).toUTCString();
              if (sec) str += "; secure";
              if (s) str += "; samesite=" + s;
              document.cookie = str;
            }`,
          });
          ctx.note("set via document.cookie (native mode)");
          return;
        }
        if (sub === "clear") {
          const nameFilter =
            ctx.args.positional[1]?.text ?? stringFlag(flags, "name");
          const urlArg = stringFlag(flags, "url");
          if (urlArg && !sameOriginUrl(pageUrl, normalizeUrl(urlArg), false)) {
            throw new StepError(
              "Cannot clear cookies for another origin in strict native mode; navigate there first",
            );
          }
          await ctx.native.executeScript(tabId, {
            world: "ISOLATED",
            args: [nameFilter ?? null],
            code: `(targetName) => {
              const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
              const names = document.cookie.split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
                const eq = p.indexOf("=");
                return safeDecode(eq === -1 ? p : p.slice(0, eq));
              }).filter((n) => !targetName || n === targetName);
              for (const n of names) {
                document.cookie = encodeURIComponent(n) + "=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";
              }
            }`,
          });
          ctx.note("cleared non-httpOnly cookies (native mode)");
          return;
        }
        throw new StepError("cookies takes get, set, or clear");
      }

      const page = await ctx.page();

      if (sub === "get") {
        const format = parseCookieFormat(flags.format);
        const urlArg = ctx.args.positional[1]?.text ?? stringFlag(flags, "url");
        const nameFilter = stringFlag(flags, "name");
        const pageUrl = page.url();
        const targetUrl = urlArg
          ? normalizeUrl(urlArg)
          : /^https?:/i.test(pageUrl)
            ? pageUrl
            : undefined;
        let items: Array<{
          name: string;
          value: string;
          domain?: string;
          path?: string;
          httpOnly?: boolean;
          secure?: boolean;
        }>;
        try {
          const all = await page
            .context()
            .cookies(targetUrl ? [targetUrl] : undefined);
          items = nameFilter ? all.filter((c) => c.name === nameFilter) : all;
        } catch (error) {
          if (!isCdpDenied(error)) throw error;
          if (urlArg && !sameOriginAsPage(page, normalizeUrl(urlArg), false)) {
            throw new StepError(
              "Cannot read cookies for another origin when CDP cookie access is restricted; navigate there first",
            );
          }
          items = await page.evaluate((filter) => {
            const safeDecode = (s: string) => {
              try {
                return decodeURIComponent(s);
              } catch {
                return s;
              }
            };
            if (!document.cookie) return [];
            return document.cookie
              .split(";")
              .map((part) => part.trim())
              .filter(Boolean)
              .map((part) => {
                const eq = part.indexOf("=");
                const name = eq === -1 ? part : part.slice(0, eq);
                const value = eq === -1 ? "" : part.slice(eq + 1);
                return {
                  name: safeDecode(name),
                  value: safeDecode(value),
                };
              })
              .filter((c) => !filter || c.name === filter);
          }, nameFilter ?? null);
          ctx.note("non-httpOnly cookies only");
        }
        ctx.setMeta?.({ itemCount: items.length });
        const rendered =
          format === "header"
            ? items.map((c) => `${c.name}=${c.value}`).join("; ")
            : format === "text"
              ? items.length
                ? items
                    .map((c) => {
                      const flagsList = [
                        c.domain ? `domain=${c.domain}` : undefined,
                        c.httpOnly ? "httpOnly" : undefined,
                        c.secure ? "secure" : undefined,
                      ].filter(Boolean);
                      return `${c.name}=${c.value}${flagsList.length ? ` (${flagsList.join(", ")})` : ""}`;
                    })
                    .join("\n")
                : ctx.savingToFile
                  ? ""
                  : "(no cookies)"
              : compactJson(items);
        const capped = capWithMeta(
          rendered,
          max,
          "filter with --name <n>, or use --path <file> / --save to export completely",
        );
        if (capped.truncated) {
          ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
        }
        ctx.print(capped.text);
        return;
      }

      if (sub === "set") {
        const name = positional(ctx.args, 1, "<name>");
        const value = positional(ctx.args, 2, "<value>");
        const urlFlag = stringFlag(flags, "url");
        const domainFlag = stringFlag(flags, "domain");
        const pathFlag = stringFlag(flags, "path");
        const httpOnly = boolFlag(flags, "httpOnly", "http-only");
        const secure = boolFlag(flags, "secure");
        const sameSiteRaw = stringFlag(flags, "sameSite", "same-site");
        const sameSite = sameSiteRaw ? parseSameSite(sameSiteRaw) : undefined;
        const expiresRaw = stringFlag(flags, "expires");
        let expires: number | undefined;
        if (expiresRaw !== undefined) {
          expires = Number(expiresRaw);
          if (!Number.isFinite(expires)) {
            throw new StepError(
              "--expires must be a Unix timestamp in seconds",
            );
          }
        }

        const cookie: Parameters<
          ReturnType<Page["context"]>["addCookies"]
        >[0][number] = {
          name,
          value,
          ...(httpOnly ? { httpOnly: true } : {}),
          ...(secure ? { secure: true } : {}),
          ...(sameSite ? { sameSite } : {}),
          ...(expires !== undefined ? { expires } : {}),
        };

        if (domainFlag) {
          cookie.domain = domainFlag;
          cookie.path = pathFlag ?? "/";
        } else {
          const baseUrl = urlFlag ? normalizeUrl(urlFlag) : page.url();
          if (!/^https?:/i.test(baseUrl)) {
            throw new StepError(
              "Open an http(s) page or pass --url / --domain",
            );
          }
          if (pathFlag) {
            cookie.domain = new URL(baseUrl).hostname;
            cookie.path = pathFlag;
          } else {
            cookie.url = baseUrl;
          }
        }

        try {
          await page.context().addCookies([cookie]);
        } catch (error) {
          if (!isCdpDenied(error)) throw error;
          if (httpOnly) {
            throw new StepError(
              "Cannot set --httpOnly cookies when CDP cookie access is restricted",
            );
          }
          if (
            (urlFlag &&
              !sameOriginAsPage(page, normalizeUrl(urlFlag), false)) ||
            (domainFlag && !sameOriginAsPage(page, domainFlag, true))
          ) {
            throw new StepError(
              "Cannot set cookies for another origin when CDP cookie access is restricted; navigate there first",
            );
          }
          await page.evaluate(
            ({ n, v, p, s, sec, exp }) => {
              let str = `${encodeURIComponent(n)}=${encodeURIComponent(v)}; path=${p}`;
              if (exp !== undefined)
                str += `; expires=${new Date(exp * 1000).toUTCString()}`;
              if (sec) str += "; secure";
              if (s) str += `; samesite=${s}`;
              document.cookie = str;
            },
            {
              n: name,
              v: value,
              p: pathFlag ?? "/",
              s: sameSite,
              sec: secure,
              exp: expires,
            },
          );
          ctx.note("set via document.cookie");
        }
        return;
      }

      if (sub === "clear") {
        const nameFilter =
          ctx.args.positional[1]?.text ?? stringFlag(flags, "name");
        const urlArg = stringFlag(flags, "url");
        const targetUrl = urlArg
          ? normalizeUrl(urlArg)
          : /^https?:/i.test(page.url())
            ? page.url()
            : undefined;
        const domain = targetUrl ? new URL(targetUrl).hostname : undefined;
        try {
          await page.context().clearCookies({
            ...(nameFilter ? { name: nameFilter } : {}),
            ...(domain ? { domain } : {}),
          });
        } catch (error) {
          if (!isCdpDenied(error)) throw error;
          if (urlArg && !sameOriginAsPage(page, normalizeUrl(urlArg), false)) {
            throw new StepError(
              "Cannot clear cookies for another origin when CDP cookie access is restricted; navigate there first",
            );
          }
          await page.evaluate((targetName) => {
            const safeDecode = (s: string) => {
              try {
                return decodeURIComponent(s);
              } catch {
                return s;
              }
            };
            const names = document.cookie
              .split(";")
              .map((part) => part.trim())
              .filter(Boolean)
              .map((part) => {
                const eq = part.indexOf("=");
                return safeDecode(eq === -1 ? part : part.slice(0, eq));
              })
              .filter((n) => !targetName || n === targetName);
            for (const n of names) {
              document.cookie = `${encodeURIComponent(n)}=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT`;
            }
          }, nameFilter ?? null);
          ctx.note("cleared non-httpOnly cookies");
        }
        return;
      }

      throw new StepError("cookies takes get, set, or clear");
    },
  },
  {
    name: "storage",
    outputFile: (args) =>
      args.positional[1]?.text === "keys" || args.positional[1]?.text === "get",
    saveExt: (args) => {
      const f =
        typeof args.flags.format === "string"
          ? args.flags.format.toLowerCase()
          : undefined;
      if (f === "text") return "txt";
      if (f === "json") return "json";
      const action = args.positional[1]?.text;
      const key = args.positional[2]?.text;
      return action === "get" && key !== undefined ? "txt" : "json";
    },
    usage:
      "storage local|session keys [--format json|text] | storage local|session get [<key>] [--format json|text] [--max N|all] [--path <file>|--save] | set <key> <value> | delete <key> | clear",
    help: "Reads or modifies window.localStorage or window.sessionStorage on the current page. `keys` lists key names and byte sizes without dumping huge values. `get` without a key prints all pairs as JSON; `--path`/`--save` exports complete results.",
    flags: { max: true, path: true, save: false, format: true },
    maxArgs: 4,
    echo: (args) => {
      const area = args.positional[0]?.text;
      const action = args.positional[1]?.text;
      if (action === "set") {
        const key = args.positional[2]?.text;
        return `storage ${area ?? ""} set${key ? ` ${key}` : ""}`.trim();
      }
      return `storage ${args.positional.map((t) => t.text).join(" ")}`.trim();
    },
    async run(ctx: StepContext) {
      const area = positional(ctx.args, 0, "local or session");
      if (area !== "local" && area !== "session") {
        throw new StepError("storage takes local or session");
      }
      const action = positional(
        ctx.args,
        1,
        "keys, get, set, delete, or clear",
      );
      if (action !== "keys" && action !== "get" && ctx.args.flags.save) {
        throw new StepError(
          "--save only goes with `storage keys` or `storage get`",
        );
      }
      const max = outputCap(
        ctx.args.flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );

      // Zero-CDP native fast path in `auto`/`native` modes (ISOLATED world shares same-origin Web Storage with zero MAIN-world footprint)
      if (ctx.native?.preferred && ctx.native?.available) {
        const tabId = ctx.native.requireTabId();
        try {
          const tabInfo = await ctx.native.getTab(tabId);
          assertWebStorageUrl(tabInfo.url);
          if (action === "keys") {
            const format = parseStorageFormat(ctx.args.flags.format, "json");
            const { value } = await ctx.native.executeScript(tabId, {
              world: "ISOLATED",
              args: [area],
              code: `(which) => {
                const store = which === "local" ? window.localStorage : window.sessionStorage;
                const encoder = new TextEncoder();
                const out = [];
                for (let i = 0; i < store.length; i++) {
                  const k = store.key(i);
                  if (k !== null) out.push({ key: k, bytes: encoder.encode(store.getItem(k) ?? "").length });
                }
                return out.sort((a, b) => b.bytes - a.bytes);
              }`,
            });
            const entries = (Array.isArray(value) ? value : []) as Array<{
              key: string;
              bytes: number;
            }>;
            ctx.setMeta?.({ itemCount: entries.length });
            const rendered =
              format === "text"
                ? entries.length
                  ? entries.map((e) => `${e.key} (${e.bytes} B)`).join("\n")
                  : ctx.savingToFile
                    ? ""
                    : "(no keys)"
                : compactJson(entries);
            const capped = capWithMeta(
              rendered,
              max,
              "use --path <file> / --save to export completely",
            );
            if (capped.truncated) {
              ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
            }
            ctx.print(capped.text);
            return;
          }
          if (action === "get") {
            const key = ctx.args.positional[2]?.text;
            if (key !== undefined) {
              const format = parseStorageFormat(ctx.args.flags.format, "text");
              const { value } = await ctx.native.executeScript(tabId, {
                world: "ISOLATED",
                args: [area, key],
                code: `(which, k) => {
                  const store = which === "local" ? window.localStorage : window.sessionStorage;
                  return store.getItem(k);
                }`,
              });
              if (value === null || value === undefined) {
                ctx.print(
                  ctx.savingToFile
                    ? format === "json"
                      ? "null"
                      : ""
                    : "(none)",
                );
                return;
              }
              const val = String(value);
              const rendered = format === "json" ? compactJson(val) : val;
              const capped = capWithMeta(
                rendered,
                max,
                "use --path <file> / --save to export completely",
              );
              if (capped.truncated) {
                ctx.setMeta?.({
                  truncated: true,
                  totalChars: capped.totalChars,
                });
              }
              ctx.print(capped.text);
              return;
            }
            const format = parseStorageFormat(ctx.args.flags.format, "json");
            const { value } = await ctx.native.executeScript(tabId, {
              world: "ISOLATED",
              args: [area],
              code: `(which) => {
                const store = which === "local" ? window.localStorage : window.sessionStorage;
                const out = {};
                for (let i = 0; i < store.length; i++) {
                  const k = store.key(i);
                  if (k !== null) out[k] = store.getItem(k) ?? "";
                }
                return out;
              }`,
            });
            const all = (
              value && typeof value === "object" ? value : {}
            ) as Record<string, string>;
            const keys = Object.keys(all);
            ctx.setMeta?.({ itemCount: keys.length });
            const rendered =
              format === "text"
                ? keys.length
                  ? keys.map((k) => `${k}=${all[k]}`).join("\n")
                  : ctx.savingToFile
                    ? ""
                    : "(empty)"
                : compactJson(all);
            const capped = capWithMeta(
              rendered,
              max,
              `run \`storage ${area} keys\` to inspect sizes first, or use --path <file> / --save to export completely`,
            );
            if (capped.truncated) {
              ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
            }
            ctx.print(capped.text);
            return;
          }
          if (action === "set") {
            const key = positional(ctx.args, 2, "<key>");
            const value = positional(ctx.args, 3, "<value>");
            await ctx.native.executeScript(tabId, {
              world: "ISOLATED",
              args: [area, key, value],
              code: `(which, k, v) => {
                const store = which === "local" ? window.localStorage : window.sessionStorage;
                store.setItem(k, v);
              }`,
            });
            return;
          }
          if (action === "delete") {
            const key = positional(ctx.args, 2, "<key>");
            await ctx.native.executeScript(tabId, {
              world: "ISOLATED",
              args: [area, key],
              code: `(which, k) => {
                const store = which === "local" ? window.localStorage : window.sessionStorage;
                store.removeItem(k);
              }`,
            });
            return;
          }
          if (action === "clear") {
            await ctx.native.executeScript(tabId, {
              world: "ISOLATED",
              args: [area],
              code: `(which) => {
                const store = which === "local" ? window.localStorage : window.sessionStorage;
                store.clear();
              }`,
            });
            return;
          }
          throw new StepError(
            "storage action must be keys, get, set, delete, or clear",
          );
        } catch (error) {
          if (error instanceof StepError) throw error;
          if (ctx.native.strict || !isNativeFallbackError(error)) {
            throw error;
          }
        }
      }

      const page = await ctx.page();
      assertWebStorageOrigin(page);

      if (action === "keys") {
        const format = parseStorageFormat(ctx.args.flags.format, "json");
        const entries = await page.evaluate((which) => {
          const store =
            which === "local" ? window.localStorage : window.sessionStorage;
          const encoder = new TextEncoder();
          const out: Array<{ key: string; bytes: number }> = [];
          for (let i = 0; i < store.length; i++) {
            const k = store.key(i);
            if (k !== null) {
              out.push({
                key: k,
                bytes: encoder.encode(store.getItem(k) ?? "").length,
              });
            }
          }
          return out.sort((a, b) => b.bytes - a.bytes);
        }, area);
        ctx.setMeta?.({ itemCount: entries.length });
        const rendered =
          format === "text"
            ? entries.length
              ? entries.map((e) => `${e.key} (${e.bytes} B)`).join("\n")
              : ctx.savingToFile
                ? ""
                : "(no keys)"
            : compactJson(entries);
        const capped = capWithMeta(
          rendered,
          max,
          "use --path <file> / --save to export completely",
        );
        if (capped.truncated) {
          ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
        }
        ctx.print(capped.text);
        return;
      }

      if (action === "get") {
        const key = ctx.args.positional[2]?.text;
        if (key !== undefined) {
          const format = parseStorageFormat(ctx.args.flags.format, "text");
          const val = await page.evaluate(
            ([which, k]) => {
              const store =
                which === "local" ? window.localStorage : window.sessionStorage;
              return store.getItem(k);
            },
            [area, key] as const,
          );
          if (val === null) {
            ctx.print(
              ctx.savingToFile ? (format === "json" ? "null" : "") : "(none)",
            );
            return;
          }
          const rendered = format === "json" ? compactJson(val) : val;
          const capped = capWithMeta(
            rendered,
            max,
            "use --path <file> / --save to export completely",
          );
          if (capped.truncated) {
            ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
          }
          ctx.print(capped.text);
        } else {
          const format = parseStorageFormat(ctx.args.flags.format, "json");
          const all = await page.evaluate((which) => {
            const store =
              which === "local" ? window.localStorage : window.sessionStorage;
            const out: Record<string, string> = {};
            for (let i = 0; i < store.length; i++) {
              const k = store.key(i);
              if (k !== null) out[k] = store.getItem(k) ?? "";
            }
            return out;
          }, area);
          const keys = Object.keys(all);
          ctx.setMeta?.({ itemCount: keys.length });
          const rendered =
            format === "text"
              ? keys.length
                ? keys.map((k) => `${k}=${all[k]}`).join("\n")
                : ctx.savingToFile
                  ? ""
                  : "(empty)"
              : compactJson(all);
          const capped = capWithMeta(
            rendered,
            max,
            `run \`storage ${area} keys\` to inspect sizes first, or use --path <file> / --save to export completely`,
          );
          if (capped.truncated) {
            ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
          }
          ctx.print(capped.text);
        }
        return;
      }

      if (action === "set") {
        const key = positional(ctx.args, 2, "<key>");
        const value = positional(ctx.args, 3, "<value>");
        await page.evaluate(
          ([which, k, v]) => {
            const store =
              which === "local" ? window.localStorage : window.sessionStorage;
            store.setItem(k, v);
          },
          [area, key, value] as const,
        );
        return;
      }

      if (action === "delete") {
        const key = positional(ctx.args, 2, "<key>");
        await page.evaluate(
          ([which, k]) => {
            const store =
              which === "local" ? window.localStorage : window.sessionStorage;
            store.removeItem(k);
          },
          [area, key] as const,
        );
        return;
      }

      if (action === "clear") {
        await page.evaluate((which) => {
          const store =
            which === "local" ? window.localStorage : window.sessionStorage;
          store.clear();
        }, area);
        return;
      }

      throw new StepError(
        "storage action must be keys, get, set, delete, or clear",
      );
    },
  },
];
