import { fileURLToPath } from "node:url";

import { RELAY_PROTOCOL_VERSION } from "@browsermcp/protocol";

import {
  CliUsageError,
  detectErrorOutputMode,
  type GlobalOptions,
  parseCliArgv,
} from "@/cli/argv-parser";
import {
  formatDaemonStatusList,
  formatVersionReport,
  inspectDaemons,
  stopDaemons,
} from "@/cli/daemon-admin";
import { formatDoctorReport, runDoctor } from "@/cli/doctor";
import {
  findHelpCommand,
  formatCommandHelp,
  helpJsonPayload,
  MAIN_HELP_TEXT,
} from "@/cli/help";
import {
  formatDefaultInstance,
  formatInstanceList,
  formatSessionInfo,
  formatSessionList,
  type OutputMode,
  presentError,
  type PresentedOutput,
  presentMeta,
  presentRunResult,
  resolveOutputMode,
} from "@/cli/presenter";
import {
  CLIENT_PROTOCOL_VERSION,
  type CommandInput,
  type ExtendedClientToDaemonMethods,
} from "@/contracts";
import { loadOrCreateApiToken, rotateApiToken } from "@/daemon/api-token";
import { browserMcpHome } from "@/daemon/paths";
import { DaemonClient, type DaemonClientOptions } from "@/thin/daemon-client";
import { createFileAccess } from "@/thin/files";
import { runThin, type ThinOptions } from "@/thin/server";
import { debugLog, type Logger } from "@/utils/log";
import { errorMessage } from "@/utils/rpc";
import { VERSION } from "@/version";

export type DaemonClientLike = {
  readonly sessionId?: string;
  readonly instanceId?: string;
  connect?(): Promise<unknown>;
  request<M extends keyof ExtendedClientToDaemonMethods & string>(
    method: M,
    params: ExtendedClientToDaemonMethods[M]["params"],
    options?: { timeoutMs?: number },
  ): Promise<ExtendedClientToDaemonMethods[M]["result"]>;
  close(): void;
};

export type CliDeps = {
  home?: string;
  version?: string;
  daemonCommand?: string[];
  env?: NodeJS.ProcessEnv;
  readStdin?: () => Promise<string>;
  createClient?: (options: DaemonClientOptions) => DaemonClientLike;
  runMcp?: (options: ThinOptions) => Promise<void>;
  log?: Logger;
};

const MIN_CLI_RPC_TIMEOUT_MS = 120_000;
const MAX_CLI_RPC_TIMEOUT_MS = 320_000;
const CLI_RPC_TIMEOUT_BUFFER_MS = 20_000;
const IMPLICIT_SCREENSHOT_TIMEOUT_MS = 90_000;
const IMPLICIT_PDF_DOWNLOAD_TIMEOUT_MS = 60_000;
const IMPLICIT_NAVIGATION_TIMEOUT_MS = 45_000;
const IMPLICIT_DEFAULT_STEP_TIMEOUT_MS = 30_000;

/**
 * Strips single- and double-quoted segments from a DSL command line so regex scans
 * for `--timeout <ms>` never match text inside quoted arguments (e.g. `fill e1 "--timeout 5000"`).
 */
function stripQuotedSegments(line: string): string {
  let out = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Computes the CLI→Daemon RPC timeout dynamically from command `--timeout <ms>` flags
 * (and implicit screenshot budgets), always at least `Math.max(120_000, cmdTimeout + 20_000)`
 * so long tiled screenshots and heavy DOM exports never get cut off prematurely by the CLI socket.
 */
export function computeCliRpcTimeoutMs(
  input: CommandInput,
  options?: { parallel?: boolean; concurrency?: number },
): number {
  const defaultBudgetForCmd = (cmd: string | undefined): number => {
    if (cmd === "screenshot") return IMPLICIT_SCREENSHOT_TIMEOUT_MS;
    if (cmd === "pdf" || cmd === "download") {
      return IMPLICIT_PDF_DOWNLOAD_TIMEOUT_MS;
    }
    if (cmd === "goto" || cmd === "tab" || cmd === "window") {
      return IMPLICIT_NAVIGATION_TIMEOUT_MS;
    }
    return IMPLICIT_DEFAULT_STEP_TIMEOUT_MS;
  };

  const stepTimeoutFromArgv = (argv: string[]): number => {
    let explicit = 0;
    for (let i = 0; i < argv.length; i++) {
      const tok = argv[i];
      if (tok === "--") break;
      if (tok === "--timeout" && argv[i + 1] && /^\d+$/.test(argv[i + 1]!)) {
        explicit = Math.max(explicit, Number.parseInt(argv[i + 1]!, 10));
        i++;
      } else if (tok?.startsWith("--timeout=")) {
        const raw = tok.slice("--timeout=".length);
        if (/^\d+$/.test(raw)) {
          explicit = Math.max(explicit, Number.parseInt(raw, 10));
        }
      }
    }
    if (explicit > 0) {
      return explicit;
    }
    return defaultBudgetForCmd(argv[0]);
  };

  const stepTimeoutFromLine = (line: string): number => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return 0;
    const unquoted = stripQuotedSegments(line);
    const beforeDoubleDash = unquoted.split(/\s--\s/, 1)[0] ?? unquoted;
    let explicit = 0;
    const regex = /(?:^|\s)--timeout(?:=|\s+)(\d+)\b/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(beforeDoubleDash)) !== null) {
      explicit = Math.max(explicit, Number.parseInt(match[1]!, 10));
    }
    if (explicit > 0) {
      return explicit;
    }
    const firstWord = trimmed.split(/\s/, 1)[0];
    return defaultBudgetForCmd(firstWord);
  };

  const stepBudgets: number[] = [];
  if (input.kind === "argv") {
    stepBudgets.push(stepTimeoutFromArgv(input.argv));
  } else if (input.kind === "lines") {
    const lines = Array.isArray(input.input)
      ? input.input
      : input.input.split(/\r?\n/);
    for (const line of lines) {
      const b = stepTimeoutFromLine(line);
      if (b > 0) stepBudgets.push(b);
    }
  } else {
    for (const step of input.steps) {
      if (step.kind === "argv") {
        stepBudgets.push(stepTimeoutFromArgv(step.argv));
      } else {
        for (const line of step.input.split(/\r?\n/)) {
          const b = stepTimeoutFromLine(line);
          if (b > 0) stepBudgets.push(b);
        }
      }
    }
  }

  let cmdTimeout: number;
  if (options?.parallel && stepBudgets.length > 1) {
    const conc = Math.max(1, options.concurrency ?? 4);
    const sum = stepBudgets.reduce((a, b) => a + b, 0);
    const maxOne = Math.max(...stepBudgets);
    cmdTimeout = Math.max(maxOne, Math.ceil(sum / conc));
  } else {
    cmdTimeout = stepBudgets.reduce((a, b) => a + b, 0);
  }

  return Math.min(
    MAX_CLI_RPC_TIMEOUT_MS,
    Math.max(MIN_CLI_RPC_TIMEOUT_MS, cmdTimeout + CLI_RPC_TIMEOUT_BUFFER_MS),
  );
}

function createClientForInvocation(
  options: GlobalOptions,
  session: DaemonClientOptions["session"],
  deps: CliDeps,
  extra?: { noIdleExit?: boolean },
): DaemonClientLike {
  const home = deps.home ?? browserMcpHome(deps.env);
  const version = deps.version ?? VERSION;
  const daemonCommand = deps.daemonCommand ?? [
    process.execPath,
    fileURLToPath(new URL("./daemon.js", import.meta.url)),
  ];
  const clientOptions: DaemonClientOptions = {
    home,
    port: options.port,
    ...(extra?.noIdleExit ? { noIdleExit: true } : {}),
    version,
    daemonCommand,
    client: () => ({ name: "browsermcp-cli", version }),
    capabilities: options.capabilities,
    session,
    files: createFileAccess(async () => [process.cwd()]),
    log: deps.log ?? debugLog,
  };
  return deps.createClient
    ? deps.createClient(clientOptions)
    : new DaemonClient(clientOptions);
}

async function runSessionCommand(
  subcommand: string,
  args: string[],
  options: GlobalOptions,
  mode: OutputMode,
  deps: CliDeps,
): Promise<PresentedOutput> {
  const client = createClientForInvocation(
    options,
    { kind: "cli", persistent: false },
    deps,
  );
  try {
    if (subcommand === "new") {
      let name: string | undefined;
      let groupColor: string | undefined;
      let windowId: number | undefined = options.windowId;
      let newWindow = false;
      let isolation: "tab-group" | "window" | undefined;
      const positional: string[] = [];

      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--name") {
          const val = args[++i];
          if (!val?.trim()) throw new CliUsageError("--name requires a value");
          name = val.trim();
        } else if (arg === "--color") {
          const val = args[++i];
          if (!val?.trim()) throw new CliUsageError("--color requires a value");
          groupColor = val.trim();
        } else if (arg === "--new-window") {
          newWindow = true;
        } else if (arg === "--window") {
          const val = args[++i];
          if (!val?.trim())
            throw new CliUsageError("--window requires a value");
          if (val.trim() === "new") {
            newWindow = true;
          } else if (/^\d+$/.test(val.trim()) && Number(val.trim()) > 0) {
            windowId = Number(val.trim());
          } else {
            throw new CliUsageError(
              "--window takes a positive window ID or `new`",
            );
          }
        } else if (arg === "--isolation") {
          const val = args[++i]?.trim();
          if (val !== "tab-group" && val !== "window") {
            throw new CliUsageError(
              "--isolation takes `tab-group` or `window`",
            );
          }
          isolation = val;
        } else if (arg.startsWith("-")) {
          throw new CliUsageError(`Unknown flag for session new: ${arg}`);
        } else {
          positional.push(arg);
        }
      }
      if (positional.length > 1) {
        throw new CliUsageError(
          "Usage: browsermcp session new [<id>] [--name <label>] [--color <color>] [--window <id|new>] [--isolation tab-group|window]",
        );
      }
      if (newWindow && !isolation) {
        isolation = "window";
      }
      const explicitId =
        positional[0] ??
        (options.sessionExplicit ? options.sessionId : undefined);
      const summary = await client.request("session/new", {
        ...(explicitId ? { id: explicitId } : {}),
        ...(name ? { name } : {}),
        ...(groupColor ? { groupColor } : {}),
        ...(options.instanceId ? { instanceId: options.instanceId } : {}),
        ...(windowId !== undefined ? { windowId } : {}),
        ...(newWindow ? { newWindow: true } : {}),
        ...(isolation ? { isolation } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
        clientName: "browsermcp-cli",
      });
      return presentMeta(
        {
          json: { ok: true, sessionId: summary.id, ...summary },
          text: summary.id,
          quiet: summary.id,
        },
        mode,
      );
    }

    if (subcommand === "list") {
      if (args.length > 0) {
        throw new CliUsageError("Usage: browsermcp session list");
      }
      const { sessions } = await client.request("session/list", {});
      const activeId = options.sessionId ?? "default";
      return presentMeta(
        {
          json: { ok: true, sessions },
          text: formatSessionList(sessions, activeId),
          quiet: sessions.map((s) => s.id).join("\n"),
        },
        mode,
      );
    }

    if (subcommand === "info") {
      if (args.length > 1) {
        throw new CliUsageError("Usage: browsermcp session info [<id>]");
      }
      const targetId = args[0] ?? options.sessionId ?? "default";
      const session = await client.request("session/info", {
        sessionId: targetId,
      });
      return presentMeta(
        {
          json: { ok: true, session },
          text: formatSessionInfo(session),
          quiet: session.id,
        },
        mode,
      );
    }

    if (subcommand === "close") {
      const all = args.includes("--all");
      const positional = args.filter((arg) => arg !== "--all");
      for (const arg of positional) {
        if (arg.startsWith("-")) {
          throw new CliUsageError(`Unknown flag for session close: ${arg}`);
        }
      }
      if (all && positional.length > 0) {
        throw new CliUsageError("Pass either a session ID or --all, not both");
      }
      if (positional.length > 1) {
        throw new CliUsageError(
          "Usage: browsermcp session close [<id>] [--all]",
        );
      }
      const targetId = all
        ? undefined
        : (positional[0] ?? options.sessionId ?? "default");
      const result = await client.request(
        "session/close",
        all ? { all: true } : { sessionId: targetId },
      );
      const text =
        result.closed.length === 0
          ? "✓ no matching sessions to close"
          : `✓ closed ${result.closed.join(", ")} (${result.closedTabs} closed, ${result.ungroupedTabs} ungrouped)`;
      return presentMeta(
        {
          json: { ok: true, ...result },
          text,
          quiet: result.closed.join("\n"),
        },
        mode,
      );
    }

    throw new CliUsageError(
      "Usage: browsermcp session new|list|info|close [--all]",
    );
  } finally {
    client.close();
  }
}

async function runInstanceCommand(
  subcommand: string,
  args: string[],
  options: GlobalOptions,
  mode: OutputMode,
  deps: CliDeps,
): Promise<PresentedOutput> {
  const sessionId = options.sessionId ?? "default";
  if (subcommand === "use") {
    if (args.length !== 1) {
      throw new CliUsageError("Usage: browsermcp instance use <id|label>");
    }
    const client = createClientForInvocation(
      options,
      {
        kind: "cli",
        id: sessionId,
        persistent: true,
        ...(options.instanceId ? { instanceId: options.instanceId } : {}),
      },
      deps,
    );
    try {
      const result = await client.request("instance/use", {
        sessionId,
        instance: args[0],
      });
      const source = result.source ?? "session";
      return presentMeta(
        {
          json: { ok: true, ...result, source },
          text: `✓ session ${result.sessionId} -> ${result.instance.instanceId} (${result.instance.label}) [● current session only; global default unchanged]`,
          quiet: result.instance.instanceId,
        },
        mode,
      );
    } finally {
      client.close();
    }
  }

  const client = createClientForInvocation(
    options,
    { kind: "cli", persistent: false },
    deps,
  );
  try {
    if (subcommand === "default") {
      const clear = args.includes("--clear");
      const target = args.find((arg) => arg !== "--clear");
      const action = clear ? "clear" : target ? "set" : "get";
      const result = await client.request(
        "instance/default",
        action === "clear"
          ? { action: "clear", updatedBy: "cli" }
          : action === "set"
            ? { action: "set", instance: target, updatedBy: "cli" }
            : { action: "get" },
      );
      const def = result.defaultInstance;
      const text =
        action === "clear"
          ? "✓ cleared global default browser instance"
          : action === "set"
            ? `✓ ★ default -> ${def.instanceId}${def.browserName ? ` (${def.browserName})` : ""}`
            : formatDefaultInstance(def, result.instances);
      return presentMeta(
        {
          json: {
            ok: true,
            action,
            defaultInstance: def,
            ...(result.instances ? { instances: result.instances } : {}),
          },
          text,
          quiet: def.instanceId ?? "",
        },
        mode,
      );
    }

    if (subcommand === "list") {
      const verbose = args.includes("--verbose");
      const unexpected = args.filter((a) => a !== "--verbose");
      if (unexpected.length > 0) {
        throw new CliUsageError("Usage: browsermcp instance list [--verbose]");
      }
      const { instances, defaultInstance } = await client.request(
        "instance/list",
        {},
      );
      let currentInstanceId = options.instanceId;
      if (!currentInstanceId && mode !== "quiet") {
        const sessionInfo = await client
          .request("session/info", { sessionId })
          .catch(() => undefined);
        const sessionPinned =
          Boolean(sessionInfo?.instanceId) &&
          (sessionInfo?.instanceSource === undefined ||
            sessionInfo.instanceSource === "session" ||
            sessionInfo.instanceSource === "explicit");
        if (sessionPinned) {
          currentInstanceId = sessionInfo?.instanceId;
        }
      }
      return presentMeta(
        {
          json: {
            ok: true,
            instances,
            ...(defaultInstance ? { defaultInstance } : {}),
            ...(currentInstanceId ? { currentInstanceId } : {}),
          },
          text: formatInstanceList(
            instances,
            currentInstanceId || defaultInstance || verbose
              ? { currentInstanceId, defaultInstance, verbose }
              : undefined,
          ),
          quiet: instances.map((i) => i.instanceId).join("\n"),
        },
        mode,
      );
    }

    if (subcommand === "current") {
      if (args.length > 0) {
        throw new CliUsageError("Usage: browsermcp instance current");
      }
      const [{ instances, defaultInstance }, sessionInfo] = await Promise.all([
        client.request("instance/list", {}),
        client.request("session/info", { sessionId }).catch(() => undefined),
      ]);
      const isExplicit = Boolean(options.instanceId);
      const isSessionBound =
        !isExplicit &&
        Boolean(sessionInfo?.instanceId) &&
        (sessionInfo?.instanceSource === undefined ||
          sessionInfo.instanceSource === "session" ||
          sessionInfo.instanceSource === "explicit");
      const targetId = isExplicit
        ? options.instanceId
        : isSessionBound
          ? sessionInfo?.instanceId
          : (instances.find((item) => item.default)?.instanceId ??
            sessionInfo?.instanceId);
      const instance = targetId
        ? instances.find(
            (item) =>
              item.instanceId === targetId ||
              item.id === targetId ||
              item.label.toLowerCase() === targetId.toLowerCase(),
          )
        : undefined;
      const resolvedId = instance?.instanceId ?? targetId;
      const isGlobalDefault = Boolean(
        instance &&
        (instance.isDefault ||
          (defaultInstance?.instanceId &&
            instance.instanceId === defaultInstance.instanceId)),
      );
      const offlineDefaultId =
        !isExplicit &&
        !isSessionBound &&
        defaultInstance?.instanceId &&
        defaultInstance.online === false
          ? defaultInstance.instanceId
          : undefined;
      const source = isExplicit
        ? "explicit"
        : isSessionBound
          ? "session"
          : offlineDefaultId
            ? "fallback"
            : resolvedId
              ? "default"
              : undefined;
      const tags: string[] = [];
      if (isGlobalDefault) tags.push("★ default");
      if (isSessionBound || isExplicit) tags.push("● current");
      if (offlineDefaultId) {
        tags.push(`fallback; global default ${offlineDefaultId} offline`);
      }
      const suffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
      const text = instance
        ? `${instance.instanceId} (${instance.label})${suffix}`
        : resolvedId
          ? `${resolvedId}${suffix}`
          : "(no connected browser)";
      return presentMeta(
        {
          json: {
            ok: true,
            sessionId,
            instanceId: resolvedId ?? null,
            instance: instance ?? null,
            ...(source ? { source } : {}),
            ...(defaultInstance ? { defaultInstance } : {}),
            ...(offlineDefaultId
              ? { offlineDefaultInstanceId: offlineDefaultId }
              : {}),
          },
          text,
          quiet: resolvedId ?? "",
        },
        mode,
      );
    }

    throw new CliUsageError(
      "Usage: browsermcp instance list | use <id|label> | default [<id|label> | --clear] | current",
    );
  } finally {
    client.close();
  }
}

async function runDoctorCommand(
  args: string[],
  options: GlobalOptions,
  mode: OutputMode,
  deps: CliDeps,
): Promise<PresentedOutput> {
  const version = deps.version ?? VERSION;
  const home = deps.home ?? browserMcpHome(deps.env);
  let maxEvents: number | undefined;
  let strict = false;
  let fix = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--max-events" && args[i + 1]) {
      maxEvents = Number.parseInt(args[i + 1]!, 10);
      i++;
    } else if (args[i] === "--strict") {
      strict = true;
    } else if (args[i] === "--fix") {
      fix = true;
    }
  }
  const report = await runDoctor({
    home,
    port: options.port,
    instanceId: options.instanceId,
    maxEvents,
    currentVersion: version,
    env: deps.env,
    ...(fix
      ? {
          fix: true,
          restartDaemon: async () => {
            const res = await runDaemonCommand(
              "restart",
              [],
              options,
              "quiet",
              deps,
            );
            return {
              ok: res.exitCode === 0,
              detail: res.stdout || res.stderr || undefined,
            };
          },
        }
      : {}),
  });
  const hasErrors = report.issues.some((i) => i.severity === "error");
  const failed = hasErrors || (strict && report.issues.length > 0);
  const finalReport = failed ? { ...report, ok: false } : report;
  return presentMeta(
    {
      ok: !failed,
      exitCode: failed ? 1 : 0,
      json: finalReport,
      text: formatDoctorReport(finalReport),
      quiet: report.healthy
        ? "healthy"
        : report.issues.map((i) => `${i.code}: ${i.message}`).join("\n"),
    },
    mode,
  );
}

async function runVersionCommand(
  options: GlobalOptions,
  mode: OutputMode,
  deps: CliDeps,
): Promise<PresentedOutput> {
  const version = deps.version ?? VERSION;
  const home = deps.home ?? browserMcpHome(deps.env);
  const daemons = await inspectDaemons({
    home,
    port: options.port,
    currentVersion: version,
  });
  return presentMeta(
    {
      json: {
        ok: true,
        name: "browsermcp",
        version,
        protocolVersion: RELAY_PROTOCOL_VERSION,
        clientProtocolVersion: CLIENT_PROTOCOL_VERSION,
        daemons,
      },
      text: formatVersionReport(version, daemons),
      quiet: version,
    },
    mode,
  );
}

async function runDaemonCommand(
  subcommand: string,
  args: string[],
  options: GlobalOptions,
  mode: OutputMode,
  deps: CliDeps,
): Promise<PresentedOutput> {
  const version = deps.version ?? VERSION;
  const home = deps.home ?? browserMcpHome(deps.env);
  const env = deps.env ?? process.env;
  const all = args.includes("--all");
  const noIdleExit = args.includes("--no-idle-exit");
  const rotate = args.includes("--rotate");

  if (subcommand === "token") {
    if (rotate) {
      const rotated = rotateApiToken(home, env);
      return presentMeta(
        {
          json: {
            ok: true,
            rotated: true,
            token: rotated.token,
            source: "file",
            path: rotated.path,
            envOverride: rotated.envOverride,
          },
          text: rotated.token,
          quiet: rotated.token,
        },
        mode,
      );
    }
    const info = loadOrCreateApiToken(home, env);
    return presentMeta(
      {
        json: {
          ok: true,
          token: info.token,
          source: info.source,
          ...(info.path ? { path: info.path } : {}),
        },
        text: info.token,
        quiet: info.token,
      },
      mode,
    );
  }

  if (subcommand === "start") {
    const tokenInfo = loadOrCreateApiToken(home, env);
    const before = await inspectDaemons({
      home,
      port: options.port,
      currentVersion: version,
    });
    const already = before.find(
      (entry) =>
        entry.running &&
        !entry.needsUpgrade &&
        entry.hasToken &&
        (options.port === undefined || entry.port === options.port),
    );
    if (!already) {
      const client = createClientForInvocation(
        options,
        { kind: "cli", persistent: false },
        deps,
        { noIdleExit },
      );
      try {
        if (client.connect) {
          await client.connect();
        } else {
          await client.request("instance/list", {});
        }
      } finally {
        client.close();
      }
    }

    const daemons = await inspectDaemons({
      home,
      port: options.port,
      currentVersion: version,
    });
    const active =
      daemons.find(
        (d) =>
          d.running && (options.port === undefined || d.port === options.port),
      ) ?? daemons.find((d) => d.running);
    const noIdleExitHint =
      already && noIdleExit
        ? "; restart with `browsermcp daemon restart --no-idle-exit` to apply --no-idle-exit"
        : "";
    const summary = active
      ? `✓ daemon ${already ? "already " : ""}running on port ${active.port} (pid ${active.pid}, version ${active.version}, protocol ${active.protocol}${!already && noIdleExit ? ", no-idle-exit" : ""}${noIdleExitHint})`
      : "✓ daemon started";
    return presentMeta(
      {
        json: {
          ok: true,
          alreadyRunning: Boolean(already),
          noIdleExit: already ? null : noIdleExit,
          requestedNoIdleExit: noIdleExit,
          started: active ?? null,
          apiTokenSource: tokenInfo.source,
          ...(tokenInfo.path ? { apiTokenPath: tokenInfo.path } : {}),
          daemons,
        },
        text: summary,
        quiet: active ? String(active.port) : "",
      },
      mode,
    );
  }

  if (subcommand === "status") {
    const daemons = await inspectDaemons({
      home,
      port: all ? undefined : options.port,
      currentVersion: version,
    });
    const running = daemons.filter((d) => d.running);
    return presentMeta(
      {
        json: {
          ok: true,
          cliVersion: version,
          protocolVersion: RELAY_PROTOCOL_VERSION,
          daemons,
        },
        text: formatDaemonStatusList(daemons),
        quiet: running.map((d) => `${d.port}:${d.pid ?? ""}`).join("\n"),
      },
      mode,
    );
  }

  if (subcommand === "stop") {
    const res = await stopDaemons({
      home,
      port: options.port,
      all,
      currentVersion: version,
    });
    const ok = res.skipped.length === 0;
    const errorMsg = ok
      ? undefined
      : `Could not stop ${res.skipped.map((d) => `port ${d.port} (pid ${d.pid}: ${d.reason})`).join(", ")}`;
    const lines: string[] = [];
    if (res.stopped.length > 0) {
      lines.push(
        `✓ stopped ${res.stopped.map((d) => `port ${d.port} (pid ${d.pid})`).join(", ")}`,
      );
    }
    if (res.skipped.length > 0) {
      lines.push(
        `✗ failed to stop ${res.skipped.map((d) => `port ${d.port} (pid ${d.pid}: ${d.reason})`).join(", ")}`,
      );
    }
    if (lines.length === 0) {
      lines.push("✓ no running Browser MCP daemons to stop");
    }
    return presentMeta(
      {
        ok,
        exitCode: ok ? 0 : 1,
        json: {
          ok,
          exitCode: ok ? 0 : 1,
          ...res,
          ...(errorMsg ? { error: errorMsg } : {}),
        },
        text: lines.join("\n"),
        quiet: res.stopped.map((d) => String(d.port)).join("\n"),
      },
      mode,
    );
  }

  if (subcommand === "restart") {
    const stoppedRes = await stopDaemons({
      home,
      port: options.port,
      all,
      currentVersion: version,
    });
    if (stoppedRes.skipped.length > 0) {
      const msg = stoppedRes.skipped
        .map((d) => `port ${d.port} (pid ${d.pid}: ${d.reason})`)
        .join(", ");
      return presentMeta(
        {
          ok: false,
          exitCode: 1,
          json: {
            ok: false,
            exitCode: 1,
            ...stoppedRes,
            error: `Could not stop ${msg}`,
          },
          text: `✗ could not stop ${msg}`,
        },
        mode,
      );
    }

    const client = createClientForInvocation(
      options,
      { kind: "cli", persistent: false },
      deps,
      { noIdleExit },
    );
    try {
      if (client.connect) {
        await client.connect();
      } else {
        await client.request("instance/list", {});
      }
    } finally {
      client.close();
    }

    const daemons = await inspectDaemons({
      home,
      port: options.port,
      currentVersion: version,
    });
    const running = daemons.filter((d) => d.running);
    const active = running[0];
    const summary = active
      ? `✓ daemon running on port ${active.port} (pid ${active.pid}, version ${active.version}, protocol ${active.protocol})`
      : "✓ daemon restarted";
    return presentMeta(
      {
        json: {
          ok: true,
          stopped: stoppedRes.stopped,
          started: active ?? null,
          daemons,
        },
        text: summary,
        quiet: active ? String(active.port) : "",
      },
      mode,
    );
  }

  throw new CliUsageError(
    "Usage: browsermcp daemon start|status|stop|restart|token [--port <p> | --all] [--no-idle-exit] [--rotate] [--json]",
  );
}

export async function executeCli(
  argv: string[],
  deps: CliDeps = {},
): Promise<PresentedOutput> {
  const version = deps.version ?? VERSION;
  let mode: OutputMode = resolveOutputMode(detectErrorOutputMode(argv));

  try {
    const parsed = await parseCliArgv(argv, {
      env: deps.env,
      readStdin: deps.readStdin,
    });
    mode = resolveOutputMode(parsed.options);

    if (parsed.kind === "version") {
      return presentMeta(
        {
          json: {
            ok: true,
            name: "browsermcp",
            version,
            protocolVersion: RELAY_PROTOCOL_VERSION,
            clientProtocolVersion: CLIENT_PROTOCOL_VERSION,
          },
          text: version,
          quiet: version,
        },
        mode,
      );
    }

    if (parsed.kind === "help") {
      if (parsed.command) {
        const entry = findHelpCommand(parsed.command);
        if (!entry) {
          return presentError(
            `Unknown command: ${parsed.command}. Run \`browsermcp --help\``,
            2,
            mode,
          );
        }
        return presentMeta(
          {
            json: helpJsonPayload(entry),
            text: formatCommandHelp(entry),
            quiet: entry.usage,
          },
          mode,
        );
      }
      return presentMeta(
        {
          json: helpJsonPayload(),
          text: MAIN_HELP_TEXT,
          quiet: MAIN_HELP_TEXT,
        },
        mode,
      );
    }

    if (parsed.kind === "mcp") {
      const runMcp = deps.runMcp ?? runThin;
      await runMcp({
        capabilities: parsed.options.capabilities,
        port: parsed.options.port,
        home: deps.home,
        version,
        daemonCommand: deps.daemonCommand,
        log: deps.log,
        session:
          parsed.options.sessionId ||
          parsed.options.instanceId ||
          parsed.options.mode
            ? {
                id: parsed.options.sessionId,
                instanceId: parsed.options.instanceId,
                ...(parsed.options.mode ? { mode: parsed.options.mode } : {}),
              }
            : undefined,
      });
      return { stdout: "", stderr: "", exitCode: 0 };
    }

    if (parsed.kind === "meta") {
      if (parsed.command === "version") {
        return await runVersionCommand(parsed.options, mode, deps);
      }
      if (parsed.command === "doctor") {
        return await runDoctorCommand(parsed.args, parsed.options, mode, deps);
      }
      if (parsed.command === "daemon") {
        return await runDaemonCommand(
          parsed.subcommand,
          parsed.args,
          parsed.options,
          mode,
          deps,
        );
      }
      if (parsed.command === "session") {
        return await runSessionCommand(
          parsed.subcommand,
          parsed.args,
          parsed.options,
          mode,
          deps,
        );
      }
      if (parsed.command === "close") {
        return await runSessionCommand(
          "close",
          parsed.args,
          parsed.options,
          mode,
          deps,
        );
      }
      return await runInstanceCommand(
        parsed.subcommand,
        parsed.args,
        parsed.options,
        mode,
        deps,
      );
    }

    // Browser command / batch execution
    const sessionId = parsed.options.sessionId ?? "default";
    const client = createClientForInvocation(
      parsed.options,
      {
        kind: "cli",
        id: sessionId,
        persistent: true,
        ...(parsed.options.instanceId
          ? { instanceId: parsed.options.instanceId }
          : {}),
        ...(parsed.options.mode ? { mode: parsed.options.mode } : {}),
      },
      deps,
    );
    try {
      const rpcTimeoutMs = computeCliRpcTimeoutMs(parsed.input, {
        parallel: parsed.options.parallel,
        concurrency: parsed.options.concurrency,
      });
      const result = await client.request(
        "command/run",
        {
          sessionId,
          commands: parsed.input,
          bail: parsed.options.bail,
          ...(parsed.options.instanceId
            ? { instanceId: parsed.options.instanceId }
            : {}),
          ...(parsed.options.windowId !== undefined
            ? { windowId: parsed.options.windowId }
            : {}),
          ...(parsed.options.tabId !== undefined
            ? { tabId: parsed.options.tabId }
            : {}),
          ...(parsed.options.capabilities.length > 0
            ? { capabilities: parsed.options.capabilities }
            : {}),
          ...(parsed.options.mode ? { mode: parsed.options.mode } : {}),
          ...(parsed.options.full ? { full: true } : {}),
          ...(parsed.options.parallel ? { parallel: true } : {}),
          ...(parsed.options.concurrency !== undefined
            ? { concurrency: parsed.options.concurrency }
            : {}),
        },
        { timeoutMs: rpcTimeoutMs },
      );
      return presentRunResult(result, mode);
    } finally {
      client.close();
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      return presentError(error.message, 2, mode);
    }
    return presentError(errorMessage(error), 1, mode);
  }
}
