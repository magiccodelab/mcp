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
        "tab list | tab new [--instance <id|label>] [<url>] | tab select <tabId> | tab close [<tabId>]   # close: tabs you opened",
      help: "Lists the browser's tabs (* marks yours), opens a background tab of your own (optionally in a specific --instance), switches to a tab (one of the user's too), or closes an AI-opened tab.",
      noPage: true,
      navigates: true,
      flags: { instance: true, browser: true },
      maxArgs: 2,
      whileDialog: true,
      timeoutMs: () => NAVIGATION_STEP_MS,
      async run(ctx) {
        const sub = positional(ctx.args, 0, "list, new, select or close");
        const instanceFlag = ctx.args.flags.instance;
        const browserFlag = ctx.args.flags.browser;
        if (
          (instanceFlag !== undefined || browserFlag !== undefined) &&
          sub !== "new"
        ) {
          throw new StepError("--instance / --browser goes with `tab new`");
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
          ctx.print(await ctx.tabs.list());
        } else if (sub === "new") {
          const url = ctx.args.positional[1]?.text;
          const tabId = await ctx.tabs.create(
            url ? normalizeUrl(url) : undefined,
            selector,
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
        } else if (sub === "close") {
          await ctx.tabs.close(ctx.args.positional[1] ? id() : undefined);
        } else {
          throw new StepError("tab takes list, new, select or close");
        }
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
      usage: "session list | session info",
      help: "Lists active task sessions (isolated tab groups inside instances) or prints details of the current task session.",
      noPage: true,
      allowWithoutBrowser: true,
      whileDialog: true,
      maxArgs: 1,
      async run(ctx) {
        const sub = ctx.args.positional[0]?.text ?? "info";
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
                    const tabCount = `${s.tabs.length} tab${s.tabs.length === 1 ? "" : "s"}`;
                    const curTab =
                      s.currentTabId !== null
                        ? `, current ${s.currentTabId}`
                        : "";
                    return `${s.id === cur ? "*" : " "} ${s.id} (${s.kind}${s.persistent ? ", persistent" : ""})${inst} — ${tabCount}${curTab}`;
                  })
                  .join("\n")
              : "(no sessions)",
          );
          return;
        }
        throw new StepError("session takes list or info");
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
