/**
 * Tab, instance, session, and help commands: `tab`, `instance` (alias `browser`),
 * `session`, and `help`.
 */
import {
  NAVIGATION_STEP_MS,
  normalizeUrl,
  positional,
} from "@/commands/handlers/shared";
import { StepError } from "@/commands/output";
import {
  type CommandDef,
  type CommandMetadata,
  type StepContext,
  TARGETS_HELP,
} from "@/commands/types";
import type { DefaultInstanceRecord } from "@/contracts";

function formatDefaultSummary(record: DefaultInstanceRecord | null): string {
  if (!record?.instanceId) return "none";
  const name = record.browserName
    ? ` ${JSON.stringify(record.browserName)}`
    : "";
  const status = record.online === false ? " (offline)" : "";
  return `${record.instanceId}${name}${status}`;
}

function formatCommandMetadata(command: CommandDef): CommandMetadata {
  const flags: Record<string, "boolean" | "string"> = {};
  for (const [key, takesValue] of Object.entries(command.flags ?? {})) {
    flags[key] = takesValue ? "string" : "boolean";
  }
  const max = command.maxArgs ?? 0;
  return {
    name: command.name,
    usage: command.usage,
    help: command.help,
    flags,
    maxArgs: Number.isFinite(max) ? max : null,
    ...(command.capability ? { capability: command.capability } : {}),
  };
}

async function runInstanceCommand(ctx: StepContext) {
  const sub = positional(ctx.args, 0, "list, use, default, or current");
  const clearFlag = Boolean(ctx.args.flags.clear);
  if (clearFlag && sub !== "default") {
    throw new StepError("--clear only goes with `instance default`");
  }
  if (sub === "list") {
    ctx.print(ctx.instances.list());
    return;
  }
  if (sub === "use") {
    const selector = positional(ctx.args, 1, "<id|label>");
    const browser = ctx.instances.use(selector);
    const globalDefault = ctx.instances.defaultInfo();
    const defaultNote = globalDefault?.instanceId
      ? `; global default stays ${formatDefaultSummary(globalDefault)}`
      : "";
    ctx.note(
      `new tabs open in ${browser.instanceId} (${JSON.stringify(browser.label)}) — session-only switch, other sessions unaffected${defaultNote}`,
    );
    return;
  }
  if (sub === "default") {
    const selector = ctx.args.positional[1]?.text;
    if (clearFlag && selector) {
      throw new StepError("Use either --clear or <id|label>, not both");
    }
    if (clearFlag) {
      const record = await ctx.instances.setDefault(null);
      ctx.note(
        "cleared global default instance (new sessions will fall back to the active browser)",
      );
      ctx.print(`global default: ${formatDefaultSummary(record)}`);
      return;
    }
    if (selector) {
      const record = await ctx.instances.setDefault(selector);
      ctx.note(
        `global default set to ${formatDefaultSummary(record)} (applies to new sessions without an explicit instance)`,
      );
      ctx.print(`global default: ${formatDefaultSummary(record)}`);
      return;
    }
    const record = ctx.instances.defaultInfo();
    const cur = ctx.instances.current();
    const lines = [`global default: ${formatDefaultSummary(record)}`];
    if (cur) {
      lines.push(
        `current session: ${cur.instanceId} ${JSON.stringify(cur.label)}${cur.connected ? "" : " (disconnected)"}`,
      );
    }
    ctx.print(lines.join("\n"));
    return;
  }
  if (sub === "current") {
    const cur = ctx.instances.current();
    if (!cur) {
      ctx.print("(none)");
      return;
    }
    const globalDefault = ctx.instances.defaultInfo();
    const isGlobalDefault =
      cur.isDefault ||
      (globalDefault?.instanceId != null &&
        globalDefault.instanceId === cur.instanceId);
    const defaultSuffix = isGlobalDefault
      ? " [★ default]"
      : globalDefault?.instanceId
        ? ` (global default: ${formatDefaultSummary(globalDefault)})`
        : "";
    ctx.print(
      `${cur.instanceId} ${JSON.stringify(cur.label)}${cur.connected ? "" : " (disconnected)"}${defaultSuffix}`,
    );
    return;
  }
  throw new StepError("instance takes list, use, default, or current");
}

export function createSessionTabCommands(
  getAllCommands: () => CommandDef[],
): CommandDef[] {
  return [
    {
      name: "tab",
      usage:
        "tab list [--instance <id>] [--window <id>] [--session <id>] [--yours] | tab new [--instance <id>] [--window <id|new>] [--active] [<url>] | tab select <tabId> | tab activate <tabId> [--focus] | tab close [<tabId>|--all-ai]",
      help: "Lists the browser's tabs (* marks current; filters: --instance, --window, --session, --yours), opens an AI tab (in a specific --instance or --window <id|new>, background by default unless --active), switches to a tab, activates a tab in its window (--focus also focuses OS window), or closes AI-opened tabs (--all-ai closes all AI tabs in this session).",
      noPage: true,
      navigates: true,
      flags: {
        instance: true,
        browser: true,
        window: true,
        session: true,
        yours: false,
        active: false,
        focus: false,
        "all-ai": false,
      },
      maxArgs: 2,
      whileDialog: true,
      timeoutMs: () => NAVIGATION_STEP_MS,
      async run(ctx) {
        const sub = positional(
          ctx.args,
          0,
          "list, new, select, activate or close",
        );
        const instanceFlag = ctx.args.flags.instance;
        const browserFlag = ctx.args.flags.browser;
        if (
          (instanceFlag !== undefined || browserFlag !== undefined) &&
          sub !== "new" &&
          sub !== "list"
        ) {
          throw new StepError(
            "--instance / --browser goes with `tab list` or `tab new`",
          );
        }
        if (
          typeof instanceFlag === "string" &&
          typeof browserFlag === "string" &&
          instanceFlag !== browserFlag
        ) {
          throw new StepError("Use either --instance or --browser, not both");
        }
        const selector =
          typeof instanceFlag === "string"
            ? instanceFlag
            : typeof browserFlag === "string"
              ? browserFlag
              : undefined;

        const id = () => {
          const value = Number(positional(ctx.args, 1, "<tabId>"));
          if (!Number.isInteger(value)) {
            throw new StepError("<tabId> is a number from `tab list`");
          }
          return value;
        };

        if (sub === "list") {
          let windowId: number | undefined;
          if (ctx.args.flags.window !== undefined) {
            const raw = ctx.args.flags.window;
            const parsed = typeof raw === "string" ? Number(raw) : NaN;
            if (!Number.isInteger(parsed) || parsed <= 0) {
              throw new StepError("--window takes a positive window ID");
            }
            windowId = parsed;
          }
          const sessionFilter =
            typeof ctx.args.flags.session === "string"
              ? ctx.args.flags.session
              : undefined;
          ctx.print(
            await ctx.tabs.list({
              ...(selector ? { instance: selector } : {}),
              ...(windowId !== undefined ? { windowId } : {}),
              ...(sessionFilter ? { sessionId: sessionFilter } : {}),
              ...(ctx.args.flags.yours ? { yoursOnly: true } : {}),
            }),
          );
        } else if (sub === "new") {
          const url = ctx.args.positional[1]?.text;
          let windowId: number | undefined;
          let newWindow = false;
          if (ctx.args.flags.window !== undefined) {
            const raw = ctx.args.flags.window;
            if (raw === "new") {
              newWindow = true;
            } else {
              const parsed = typeof raw === "string" ? Number(raw) : NaN;
              if (!Number.isInteger(parsed) || parsed <= 0) {
                throw new StepError(
                  "--window takes a positive window ID or `new`",
                );
              }
              windowId = parsed;
            }
          }
          const tabId = await ctx.tabs.create(
            url ? normalizeUrl(url) : undefined,
            selector,
            {
              ...(windowId !== undefined ? { windowId } : {}),
              ...(newWindow ? { newWindow: true } : {}),
              ...(ctx.args.flags.active ? { active: true } : {}),
            },
          );
          const label = ctx.tabs.browserOf(tabId);
          ctx.note(label ? `tab ${tabId} in ${label}` : `tab ${tabId}`);
        } else if (sub === "select") {
          const tabId = id();
          await ctx.tabs.select(tabId);
          let title = "";
          let url = "";
          if (ctx.native.available) {
            const info = await ctx.native.getTab(tabId).catch(() => null);
            if (info) {
              title = info.title ?? "";
              url = info.url ?? "";
            }
          }
          if (title || url) {
            const parts: string[] = [];
            if (title) {
              const shortTitle =
                title.length > 60 ? `${title.slice(0, 59)}…` : title;
              parts.push(JSON.stringify(shortTitle));
            }
            if (url) {
              const shortUrl = url.length > 120 ? `${url.slice(0, 119)}…` : url;
              parts.push(shortUrl);
            }
            ctx.note(`tab ${tabId}: ${parts.join(" — ")}`);
          } else {
            const list = await ctx.tabs.list().catch(() => "");
            const pattern = new RegExp(`^\\*?\\s*${tabId}\\s+(.+)$`);
            const line = list
              .split(/\r?\n/)
              .map((entry) => entry.trim())
              .find((entry) => pattern.test(entry));
            const summary = line ? pattern.exec(line)?.[1] : "";
            ctx.note(summary ? `tab ${tabId}: ${summary}` : `tab ${tabId}`);
          }
        } else if (sub === "activate") {
          const tabId = id();
          if (!ctx.tabs.activate) {
            throw new StepError(
              "tab activate is not supported by this backend",
            );
          }
          await ctx.tabs.activate(tabId, {
            focusWindow: Boolean(ctx.args.flags.focus),
          });
          ctx.note(
            `activated tab ${tabId}${ctx.args.flags.focus ? " (window focused)" : ""}`,
          );
        } else if (sub === "close") {
          if (ctx.args.flags["all-ai"]) {
            if (ctx.args.positional[1]) {
              throw new StepError("Use either <tabId> or --all-ai, not both");
            }
            if (!ctx.tabs.closeAllAi) {
              throw new StepError("--all-ai is not supported by this backend");
            }
            const res = await ctx.tabs.closeAllAi();
            ctx.note(
              `closed ${res.closedTabIds.length} AI tab${res.closedTabIds.length === 1 ? "" : "s"}`,
            );
            return;
          }
          await ctx.tabs.close(ctx.args.positional[1] ? id() : undefined);
        } else {
          throw new StepError("tab takes list, new, select, activate or close");
        }
      },
    },
    {
      name: "window",
      usage:
        "window list [--instance <id>] | window new [--instance <id>] [--url <url>] [--focus] [--state normal|minimized|maximized] | window focus <winId> | window close <winId>",
      help: "Lists browser windows, creates a new isolated AI window (unfocused normal window by default so it never steals OS focus and keeps zero-CDP capture working), focuses a window, or safely closes an AI-only window (never closes windows containing user tabs).",
      noPage: true,
      navigates: true,
      flags: {
        instance: true,
        browser: true,
        url: true,
        focus: false,
        state: true,
      },
      maxArgs: 2,
      whileDialog: true,
      timeoutMs: () => NAVIGATION_STEP_MS,
      async run(ctx) {
        if (!ctx.windows) {
          throw new StepError(
            "window commands require a backend/extension with windowOps support",
          );
        }
        const sub = positional(ctx.args, 0, "list, new, focus or close");
        const instanceFlag = ctx.args.flags.instance;
        const browserFlag = ctx.args.flags.browser;
        const selector =
          typeof instanceFlag === "string"
            ? instanceFlag
            : typeof browserFlag === "string"
              ? browserFlag
              : undefined;

        const winId = () => {
          const value = Number(positional(ctx.args, 1, "<windowId>"));
          if (!Number.isInteger(value) || value <= 0) {
            throw new StepError(
              "<windowId> is a positive number from `window list`",
            );
          }
          return value;
        };

        if (sub === "list") {
          ctx.print(
            await ctx.windows.list(
              selector ? { instance: selector } : undefined,
            ),
          );
          return;
        }
        if (sub === "new") {
          const rawUrl =
            typeof ctx.args.flags.url === "string"
              ? ctx.args.flags.url
              : ctx.args.positional[1]?.text;
          const stateRaw = ctx.args.flags.state;
          let state: "normal" | "minimized" | "maximized" | undefined;
          if (stateRaw !== undefined) {
            if (
              stateRaw !== "normal" &&
              stateRaw !== "minimized" &&
              stateRaw !== "maximized"
            ) {
              throw new StepError(
                "--state takes normal, minimized or maximized",
              );
            }
            state = stateRaw;
          }
          const created = await ctx.windows.create({
            ...(rawUrl ? { url: normalizeUrl(rawUrl) } : {}),
            ...(selector ? { instance: selector } : {}),
            focused: Boolean(ctx.args.flags.focus),
            ...(state ? { state } : {}),
          });
          const tabSuffix = created.tab ? `, tab ${created.tab.tabId}` : "";
          ctx.note(`window ${created.window.windowId}${tabSuffix}`);
          ctx.print(String(created.window.windowId));
          return;
        }
        if (sub === "focus") {
          const id = winId();
          await ctx.windows.focus(
            id,
            selector ? { instance: selector } : undefined,
          );
          ctx.note(`focused window ${id}`);
          return;
        }
        if (sub === "close") {
          const id = winId();
          const res = await ctx.windows.close(id, {
            ...(selector ? { instance: selector } : {}),
            forceAiOnly: true,
          });
          const closedCount = res.closedTabIds?.length ?? 0;
          ctx.note(
            `closed AI window ${id}${closedCount ? ` (${closedCount} tab${closedCount === 1 ? "" : "s"})` : ""}`,
          );
          return;
        }
        throw new StepError("window takes list, new, focus or close");
      },
    },
    {
      name: "instance",
      usage:
        "instance list | instance use <id|label> | instance default [<id|label>|--clear] | instance current   # alias: browser",
      help: "Lists connected Chrome instances (independent profiles with separate logins, cookies and pages; max 8) marking ★ default (global) and ● current (session). `instance use` switches ONLY this session without affecting global default or other sessions; `instance default` queries, sets, or clears (--clear) the global unique default for new sessions. Accepts instance-xxxxxx ID, slot ID (b1), or case-insensitive label. `browser` is an exact synonym.",
      noPage: true,
      allowWithoutBrowser: true,
      whileDialog: true,
      flags: { clear: false },
      maxArgs: 2,
      run: runInstanceCommand,
    },
    {
      name: "browser",
      usage:
        "browser list | browser use <id|label> | browser default [<id|label>|--clear] | browser current   # alias for `instance`",
      help: "Exact synonym for `instance`. Lists connected Chrome instances, switches this session's instance (`use`), manages the global default (`default`), or shows the current target instance.",
      listed: false,
      noPage: true,
      allowWithoutBrowser: true,
      whileDialog: true,
      flags: { clear: false },
      maxArgs: 2,
      run: runInstanceCommand,
    },
    {
      name: "session",
      usage: "session list | session info | session gc",
      help: "Lists active task sessions (isolated tab groups inside instances), prints details of the current task session, or safely garbage-collects AI-opened tabs/windows (`gc`, never touches user tabs).",
      noPage: true,
      allowWithoutBrowser: (args) => args.positional[0]?.text !== "gc",
      whileDialog: true,
      maxArgs: 1,
      async run(ctx) {
        const sub = ctx.args.positional[0]?.text ?? "info";
        if (sub === "gc") {
          if (!ctx.sessions.gc) {
            throw new StepError("session gc is not supported by this backend");
          }
          const res = await ctx.sessions.gc();
          ctx.note(
            `cleaned ${res.closedTabIds.length} AI tab${res.closedTabIds.length === 1 ? "" : "s"}${res.closedWindowIds.length ? `, ${res.closedWindowIds.length} AI window${res.closedWindowIds.length === 1 ? "" : "s"}` : ""}`,
          );
          return;
        }
        if (sub === "info") {
          const s = ctx.sessions.current();
          const tabs =
            s.tabs.map((t) => `${t.tabId}(${t.origin})`).join(", ") || "none";
          ctx.print(
            [
              `id: ${s.id}`,
              `name: ${s.name}`,
              `kind: ${s.kind}`,
              ...(s.mode ? [`mode: ${s.mode}`] : []),
              `persistent: ${s.persistent}`,
              ...(s.instanceId ? [`instance: ${s.instanceId}`] : []),
              ...(s.windowId !== undefined ? [`window: ${s.windowId}`] : []),
              ...(s.isolation ? [`isolation: ${s.isolation}`] : []),
              `currentTab: ${s.currentTabId ?? "none"}`,
              `tabs: ${tabs}`,
            ].join("  "),
          );
          return;
        }
        if (sub === "list") {
          const cur = ctx.sessions.current().id;
          const all = ctx.sessions.list();
          ctx.print(
            all.length
              ? all
                  .map((s) => {
                    const inst = s.instanceId ? ` [${s.instanceId}]` : "";
                    const win =
                      s.windowId !== undefined ? ` win=${s.windowId}` : "";
                    const tabCount = `${s.tabs.length} tab${s.tabs.length === 1 ? "" : "s"}`;
                    const curTab =
                      s.currentTabId !== null
                        ? `, current ${s.currentTabId}`
                        : "";
                    return `${s.id === cur ? "*" : " "} ${s.id} (${s.kind}${s.persistent ? ", persistent" : ""})${inst}${win} — ${tabCount}${curTab}`;
                  })
                  .join("\n")
              : "(no sessions)",
          );
          return;
        }
        throw new StepError("session takes list, info or gc");
      },
    },
    {
      name: "help",
      usage: "help [<command>] [--json]",
      help: "Prints the commands, one command's details, or structured JSON metadata with --json.",
      flags: { json: false },
      noPage: true,
      allowWithoutBrowser: true,
      whileDialog: true,
      maxArgs: 1,
      async run(ctx) {
        const all = getAllCommands();
        const available = all.filter(
          (c) => !c.capability || ctx.capabilities.includes(c.capability),
        );
        const name = ctx.args.positional[0]?.text;
        const asJson = !!ctx.args.flags.json;

        if (!name) {
          if (asJson) {
            ctx.print(
              JSON.stringify({
                concepts: {
                  instance:
                    "Independent Chrome profile with its own logins, cookies, and pages (max 8). Switch with instance list / instance use <id|label>.",
                  session:
                    "Isolated task tab group (task-N) inside an instance so concurrent agents never collide.",
                },
                commands: available
                  .filter((c) => c.listed !== false)
                  .map(formatCommandMetadata),
                targets: TARGETS_HELP,
              }),
            );
            return;
          }
          ctx.print(
            [
              ...available
                .filter((command) => command.listed !== false)
                .map((command) => command.usage),
              "",
              TARGETS_HELP,
            ].join("\n"),
          );
          return;
        }

        const command = all.find((item) => item.name === name);
        if (!command) throw new StepError(`No command ${name}. Run \`help\``);
        if (asJson) {
          ctx.print(JSON.stringify(formatCommandMetadata(command)));
          return;
        }
        const capsNote = command.capability
          ? `\nNeeds --caps ${command.capability}.`
          : "";
        ctx.print(`${command.usage}\n${command.help}${capsNote}`);
      },
    },
  ];
}

export { formatCommandMetadata };
