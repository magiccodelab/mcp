import { parseCommands } from "@/commands/parser";
import type { Capability, CommandInput, SessionMode } from "@/contracts";

const AVAILABLE_CAPABILITIES: readonly Capability[] = ["cdp"];
const AVAILABLE_MODES: readonly SessionMode[] = ["auto", "native", "debugger"];

/** Known command flags whose `--flag=value` form should be expanded to `["--flag", "value"]` for the command parser */
const EXPANDABLE_COMMAND_FLAG =
  /^--(format|quality|scale|max-side|timeout|path|world|quiet|depth|max|filter|in|button|modifiers|text|gone|gone-target|response|wait-until|wait-nav|url|fn|name|domain|same-site|sameSite|expires|instance|browser|offset|limit|role|level|method|status|type|tab|window|state|session|color|isolation|concurrency)=(.+)$/;

export class CliUsageError extends Error {
  readonly exitCode = 2 as const;
}

export type GlobalOptions = {
  sessionId?: string;
  sessionExplicit: boolean;
  instanceId?: string;
  windowId?: number;
  tabId?: number;
  port?: number;
  mode?: SessionMode;
  capabilities: Capability[];
  json: boolean;
  quiet: boolean;
  full: boolean;
  /** True when `--full` (not `--no-cap`) was supplied before the command name */
  fullFlagBeforeCommand?: boolean;
  bail: boolean;
  parallel: boolean;
  concurrency?: number;
  stdin: boolean;
  help: boolean;
  version: boolean;
};

export type ParsedCliInvocation =
  | { kind: "help"; options: GlobalOptions; command?: string }
  | { kind: "version"; options: GlobalOptions }
  | { kind: "mcp"; options: GlobalOptions; mcpArgs: string[] }
  | {
      kind: "meta";
      options: GlobalOptions;
      command:
        | "session"
        | "instance"
        | "close"
        | "daemon"
        | "doctor"
        | "version";
      subcommand: string;
      args: string[];
    }
  | {
      kind: "run";
      options: GlobalOptions;
      input: CommandInput;
    };

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliUsageError(`Invalid port: ${raw}`);
  }
  const port = Number.parseInt(raw, 10);
  if (!(port > 0 && port < 65536)) {
    throw new CliUsageError(`Invalid port: ${raw}`);
  }
  return port;
}

function parseCaps(raw: string): Capability[] {
  const requested = raw
    .split(",")
    .map((cap) => cap.trim())
    .filter(Boolean);
  const unknown = requested.filter(
    (cap) => !AVAILABLE_CAPABILITIES.includes(cap as Capability),
  );
  if (unknown.length > 0) {
    throw new CliUsageError(
      `Unknown capabilities: ${unknown.join(", ")}. Available: ${AVAILABLE_CAPABILITIES.join(", ")}`,
    );
  }
  return requested as Capability[];
}

function parsePositiveIntOption(
  flag: string,
  raw: string,
  max?: number,
): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliUsageError(`Invalid ${flag} value: ${raw}`);
  }
  const value = Number.parseInt(raw, 10);
  if (value <= 0 || (max !== undefined && value > max)) {
    throw new CliUsageError(
      max !== undefined
        ? `${flag} must be an integer between 1 and ${max}`
        : `${flag} must be a positive integer`,
    );
  }
  return value;
}

function parseMode(raw: string): SessionMode {
  const normalized = raw.trim().toLowerCase();
  if (!AVAILABLE_MODES.includes(normalized as SessionMode)) {
    throw new CliUsageError(
      `Invalid mode: ${raw}. Available: ${AVAILABLE_MODES.join(", ")}`,
    );
  }
  return normalized as SessionMode;
}

function expandCommandEqualsFlags(tokens: string[]): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (const token of tokens) {
    if (!endOfFlags && token === "--") {
      endOfFlags = true;
      out.push(token);
      continue;
    }
    if (!endOfFlags) {
      const match = EXPANDABLE_COMMAND_FLAG.exec(token);
      if (match) {
        out.push(`--${match[1]}`, match[2]!);
        continue;
      }
    }
    out.push(token);
  }
  return out;
}

function requireValue(
  flag: string,
  inlineValue: string | undefined,
  nextToken: string | undefined,
): { value: string; consumedNext: boolean } {
  if (inlineValue !== undefined) {
    if (!inlineValue.trim()) {
      throw new CliUsageError(`${flag} requires a value`);
    }
    return { value: inlineValue.trim(), consumedNext: false };
  }
  if (nextToken === undefined || !nextToken.trim()) {
    throw new CliUsageError(`${flag} requires a value`);
  }
  return { value: nextToken.trim(), consumedNext: true };
}

function splitFlagEquals(token: string): [string, string | undefined] {
  const eq = token.indexOf("=");
  if (eq === -1) return [token, undefined];
  return [token.slice(0, eq), token.slice(eq + 1)];
}

/**
 * Strips safe global flags that may appear after a command name (e.g. `get title --json`, `session new --instance id`),
 * without consuming command-specific flags like `snapshot -i`, `find -i`, `screenshot --full`, `tab new --instance <id>`, or `wait --quiet <ms>`.
 */
function stripTrailingGlobalFlags(
  tokens: string[],
  options: GlobalOptions,
  allowInstanceFlag: boolean,
  command?: string,
): string[] {
  const remaining: string[] = [];
  const allowTrailingLongInstance =
    allowInstanceFlag || (command !== "tab" && command !== "window");
  const allowTrailingShortInstance =
    allowInstanceFlag ||
    (command !== "snapshot" &&
      command !== "find" &&
      command !== "tab" &&
      command !== "window");
  const keepCommandWindowFlag =
    command === "tab" || command === "session" || command === "window";
  const keepCommandSessionFlag = command === "tab" && tokens[0] === "list";

  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (raw === "--") {
      remaining.push(...tokens.slice(i));
      break;
    }
    const [flag, inline] = splitFlagEquals(raw);
    if (flag === "--json" && inline === undefined) {
      options.json = true;
    } else if (flag === "-q" && inline === undefined) {
      options.quiet = true;
    } else if (flag === "--quiet") {
      // On `wait`, `--quiet` is the command's DOM-quiet wait flag (never global output quiet mode)
      if (command === "wait") {
        remaining.push(raw);
      } else if (inline === undefined) {
        options.quiet = true;
      } else {
        remaining.push(raw);
      }
    } else if (flag === "--no-cap" && inline === undefined) {
      options.full = true;
    } else if (
      flag === "--full" &&
      inline === undefined &&
      command !== "screenshot"
    ) {
      options.full = true;
    } else if (flag === "--bail" && inline === undefined) {
      options.bail = true;
    } else if (flag === "--keep-going" && inline === undefined) {
      options.bail = false;
    } else if (flag === "--parallel" && inline === undefined) {
      options.parallel = true;
    } else if (flag === "--concurrency") {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.concurrency = parsePositiveIntOption(flag, value, 16);
      if (consumedNext) i++;
    } else if (flag === "--tab") {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.tabId = parsePositiveIntOption(flag, value);
      if (consumedNext) i++;
    } else if (flag === "--window" && !keepCommandWindowFlag) {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.windowId = parsePositiveIntOption(flag, value);
      if (consumedNext) i++;
    } else if ((flag === "-h" || flag === "--help") && inline === undefined) {
      options.help = true;
    } else if (
      (flag === "-s" || flag === "--session") &&
      !keepCommandSessionFlag
    ) {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.sessionId = value;
      options.sessionExplicit = true;
      if (consumedNext) i++;
    } else if (flag === "--port") {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.port = parsePort(value);
      if (consumedNext) i++;
    } else if (flag === "--mode") {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.mode = parseMode(value);
      if (consumedNext) i++;
    } else if (flag === "--caps") {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.capabilities = parseCaps(value);
      if (consumedNext) i++;
    } else if (
      (allowTrailingLongInstance && flag === "--instance") ||
      (allowTrailingShortInstance && flag === "-i")
    ) {
      const { value, consumedNext } = requireValue(flag, inline, tokens[i + 1]);
      options.instanceId = value;
      if (consumedNext) i++;
    } else {
      remaining.push(raw);
    }
  }
  return remaining;
}

/**
 * Splits a positional `batch` argument into step chunks while keeping multiline quoted
 * `eval` blocks and multiline braced/bracketed `cdp` JSON blocks intact.
 */
function splitBatchPositionalSteps(entry: string): string[] {
  const rawLines = entry.split(/\r?\n/);
  const steps: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const firstWord = trimmed.split(/\s/, 1)[0] ?? "";
    if (firstWord === "eval" || firstWord === "cdp") {
      const block = [trimmed];
      while (
        i + 1 < rawLines.length &&
        hasOpenQuoteOrContainer(block.join("\n"))
      ) {
        i++;
        block.push(rawLines[i]!);
      }
      steps.push(block.join("\n").trimEnd());
    } else {
      steps.push(trimmed);
    }
  }
  return steps;
}

function hasOpenQuoteOrContainer(text: string): boolean {
  let quote: '"' | "'" | null = null;
  let braces = 0;
  let brackets = 0;
  let parens = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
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
    } else if (ch === "{") {
      braces++;
    } else if (ch === "}" && braces > 0) {
      braces--;
    } else if (ch === "[") {
      brackets++;
    } else if (ch === "]" && brackets > 0) {
      brackets--;
    } else if (ch === "(") {
      parens++;
    } else if (ch === ")" && parens > 0) {
      parens--;
    }
  }
  return quote !== null || braces > 0 || brackets > 0 || parens > 0;
}

const VALUE_TAKING_GLOBAL_FLAGS = new Set([
  "-s",
  "--session",
  "-i",
  "--instance",
  "--port",
  "--mode",
  "--caps",
  "--tab",
  "--window",
  "--concurrency",
]);

/**
 * Best-effort output mode detection for error reporting when `parseCliArgv` throws.
 * Stops at `--` and skips values of global value flags so `--json` inside arguments
 * never switches the error format to JSON unexpectedly.
 */
export function detectErrorOutputMode(argv: string[]): {
  json: boolean;
  quiet: boolean;
} {
  let json = false;
  let quiet = false;
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === "--") break;
    const [flag, inline] = splitFlagEquals(tok);
    if (!command && !tok.startsWith("-")) {
      command = tok;
      continue;
    }
    if (flag === "--json" && inline === undefined) {
      json = true;
    } else if (flag === "-q" && inline === undefined) {
      quiet = true;
    } else if (
      flag === "--quiet" &&
      inline === undefined &&
      command !== "wait"
    ) {
      quiet = true;
    } else if (VALUE_TAKING_GLOBAL_FLAGS.has(flag) && inline === undefined) {
      if (
        (flag === "-i" &&
          (command === "snapshot" ||
            command === "find" ||
            command === "tab")) ||
        (flag === "--instance" && command === "tab")
      ) {
        continue;
      }
      i++;
    }
  }
  return { json, quiet };
}

/**
 * Parses `batch --stdin` / `browsermcp --stdin`:
 * - If the first non-whitespace character is `[`, parses JSON `string[][]` directly (bypassing all shell & DSL quoting).
 * - Otherwise splits line-by-line DSL, ignoring blank lines and `#` comments.
 */
export function parseBatchInput(raw: string): CommandInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliUsageError("No commands in batch stdin");
  }
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new CliUsageError(
        `Invalid JSON batch input: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new CliUsageError(
        "JSON batch input must be an array of command argv arrays (string[][])",
      );
    }
    if (parsed.length === 0) {
      throw new CliUsageError("Empty JSON batch array");
    }
    const steps: Array<{ kind: "argv"; argv: string[] }> = [];
    for (const entry of parsed) {
      if (
        !Array.isArray(entry) ||
        entry.length === 0 ||
        !entry.every((item) => typeof item === "string")
      ) {
        throw new CliUsageError(
          "JSON batch input must be an array of non-empty string arrays (string[][])",
        );
      }
      steps.push({ kind: "argv", argv: entry });
    }
    return { kind: "batch", steps };
  }

  // Reuse `parseCommands` so multiline `eval` blocks and multiline `cdp` JSON are preserved intact
  const parsedLines = parseCommands(raw);
  if (parsedLines.length === 0) {
    throw new CliUsageError("No commands in batch stdin");
  }
  return {
    kind: "batch",
    steps: parsedLines.map((entry) => ({ kind: "lines", input: entry.source })),
  };
}

export async function parseCliArgv(
  argv: string[],
  deps: {
    env?: NodeJS.ProcessEnv;
    readStdin?: () => Promise<string>;
  } = {},
): Promise<ParsedCliInvocation> {
  const env = deps.env ?? process.env;
  const readStdin = deps.readStdin ?? readProcessStdin;

  const options: GlobalOptions = {
    sessionExplicit: false,
    capabilities: [],
    json: false,
    quiet: false,
    full: false,
    bail: true,
    parallel: false,
    stdin: false,
    help: false,
    version: false,
  };

  let index = 0;
  while (index < argv.length) {
    const raw = argv[index];
    if (raw === "--") {
      index++;
      break;
    }
    if (!raw.startsWith("-") || raw === "-") {
      break;
    }
    const [flag, inline] = splitFlagEquals(raw);
    if (flag === "-s" || flag === "--session") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.sessionId = value;
      options.sessionExplicit = true;
      index += consumedNext ? 2 : 1;
    } else if (flag === "-i" || flag === "--instance") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.instanceId = value;
      index += consumedNext ? 2 : 1;
    } else if (flag === "--port") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.port = parsePort(value);
      index += consumedNext ? 2 : 1;
    } else if (flag === "--mode") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.mode = parseMode(value);
      index += consumedNext ? 2 : 1;
    } else if (flag === "--caps") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.capabilities = parseCaps(value);
      index += consumedNext ? 2 : 1;
    } else if (flag === "--json" && inline === undefined) {
      options.json = true;
      index++;
    } else if ((flag === "-q" || flag === "--quiet") && inline === undefined) {
      options.quiet = true;
      index++;
    } else if (flag === "--full" && inline === undefined) {
      options.full = true;
      options.fullFlagBeforeCommand = true;
      index++;
    } else if (flag === "--no-cap" && inline === undefined) {
      options.full = true;
      index++;
    } else if (flag === "--bail" && inline === undefined) {
      options.bail = true;
      index++;
    } else if (flag === "--keep-going" && inline === undefined) {
      options.bail = false;
      index++;
    } else if (flag === "--parallel" && inline === undefined) {
      options.parallel = true;
      index++;
    } else if (flag === "--concurrency") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.concurrency = parsePositiveIntOption(flag, value, 16);
      index += consumedNext ? 2 : 1;
    } else if (flag === "--tab") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.tabId = parsePositiveIntOption(flag, value);
      index += consumedNext ? 2 : 1;
    } else if (flag === "--window") {
      const { value, consumedNext } = requireValue(
        flag,
        inline,
        argv[index + 1],
      );
      options.windowId = parsePositiveIntOption(flag, value);
      index += consumedNext ? 2 : 1;
    } else if (flag === "--stdin" && inline === undefined) {
      options.stdin = true;
      index++;
    } else if ((flag === "-h" || flag === "--help") && inline === undefined) {
      options.help = true;
      index++;
    } else if (
      (flag === "-V" || flag === "--version") &&
      inline === undefined
    ) {
      options.version = true;
      index++;
    } else {
      throw new CliUsageError(
        `Unknown option: ${raw}. Run \`browsermcp --help\``,
      );
    }
  }

  if (!options.sessionId) {
    options.sessionId = env.BROWSERMCP_SESSION?.trim() || undefined;
  }
  if (!options.instanceId) {
    options.instanceId = env.BROWSERMCP_INSTANCE?.trim() || undefined;
  }
  if (options.port === undefined && env.BROWSERMCP_PORT?.trim()) {
    options.port = parsePort(env.BROWSERMCP_PORT.trim());
  }
  if (options.mode === undefined && env.BROWSERMCP_MODE?.trim()) {
    options.mode = parseMode(env.BROWSERMCP_MODE.trim());
  }

  const rest = argv.slice(index);
  if (rest.length === 0) {
    if (options.version) {
      return { kind: "version", options };
    }
    if (options.stdin && !options.help) {
      return {
        kind: "run",
        options,
        input: parseBatchInput(await readStdin()),
      };
    }
    return { kind: "help", options };
  }

  const command = rest[0];
  const tail = rest.slice(1);

  if (command === "mcp") {
    const mcpArgs = stripTrailingGlobalFlags(tail, options, true);
    if (options.help) {
      return { kind: "help", options, command: "mcp" };
    }
    if (options.version) {
      return { kind: "version", options };
    }
    if (mcpArgs.length > 0) {
      throw new CliUsageError(`Unknown mcp argument: ${mcpArgs[0]}`);
    }
    return { kind: "mcp", options, mcpArgs };
  }

  if (command === "help") {
    const args = stripTrailingGlobalFlags(tail, options, true);
    if (args.length > 1) {
      throw new CliUsageError("Usage: browsermcp help [<command>] [--json]");
    }
    return { kind: "help", options, command: args[0] };
  }

  const isMetaCommand =
    command === "session" ||
    command === "instance" ||
    command === "browser" ||
    command === "close" ||
    command === "daemon" ||
    command === "status" ||
    command === "doctor" ||
    command === "version";

  const args = stripTrailingGlobalFlags(tail, options, isMetaCommand, command);
  if (options.help) {
    return { kind: "help", options, command };
  }
  if (options.version) {
    return { kind: "version", options };
  }

  if (command === "session") {
    const subcommand = args[0];
    if (subcommand === "gc") {
      if (args.length > 1) {
        throw new CliUsageError("Usage: browsermcp session gc");
      }
      return {
        kind: "run",
        options,
        input: { kind: "argv", argv: ["session", "gc"] },
      };
    }
    if (
      subcommand !== "new" &&
      subcommand !== "list" &&
      subcommand !== "info" &&
      subcommand !== "close"
    ) {
      throw new CliUsageError(
        "Usage: browsermcp session new|list|info|gc|close [--all]",
      );
    }
    return {
      kind: "meta",
      options,
      command: "session",
      subcommand,
      args: expandCommandEqualsFlags(args.slice(1)),
    };
  }

  if (command === "close") {
    return {
      kind: "meta",
      options,
      command: "close",
      subcommand: "close",
      args,
    };
  }

  if (command === "version") {
    if (args.length > 0) {
      throw new CliUsageError("Usage: browsermcp version [--json]");
    }
    return {
      kind: "meta",
      options,
      command: "version",
      subcommand: "version",
      args: [],
    };
  }

  if (command === "status") {
    for (const arg of args) {
      if (arg !== "--all") {
        throw new CliUsageError(`Unexpected argument for status: ${arg}`);
      }
    }
    if (args.includes("--all") && options.port !== undefined) {
      throw new CliUsageError("Pass either --port <p> or --all, not both");
    }
    return {
      kind: "meta",
      options,
      command: "daemon",
      subcommand: "status",
      args,
    };
  }

  if (command === "doctor") {
    const normalizedArgs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const [flag, inline] = splitFlagEquals(args[i]);
      if (flag === "--max-events") {
        const { value, consumedNext } = requireValue(flag, inline, args[i + 1]);
        if (!/^\d+$/.test(value)) {
          throw new CliUsageError(`Invalid --max-events value: ${value}`);
        }
        normalizedArgs.push("--max-events", value);
        if (consumedNext) i++;
        continue;
      }
      if (flag === "--strict" && inline === undefined) {
        normalizedArgs.push("--strict");
        continue;
      }
      if (flag === "--fix" && inline === undefined) {
        normalizedArgs.push("--fix");
        continue;
      }
      throw new CliUsageError(
        `Unexpected argument for doctor: ${args[i]}. Usage: browsermcp doctor [--port <p>] [--max-events <n>] [--strict] [--fix] [--json]`,
      );
    }
    return {
      kind: "meta",
      options,
      command: "doctor",
      subcommand: "doctor",
      args: normalizedArgs,
    };
  }

  if (command === "daemon") {
    const subcommand = args[0];
    if (
      subcommand !== "start" &&
      subcommand !== "status" &&
      subcommand !== "stop" &&
      subcommand !== "restart" &&
      subcommand !== "token"
    ) {
      throw new CliUsageError(
        "Usage: browsermcp daemon start|status|stop|restart|token [--port <p> | --all] [--no-idle-exit] [--rotate] [--json]",
      );
    }
    const restArgs = args.slice(1);
    const allowedFlags = new Set<string>(
      subcommand === "start"
        ? ["--no-idle-exit"]
        : subcommand === "restart"
          ? ["--all", "--no-idle-exit"]
          : subcommand === "token"
            ? ["--rotate"]
            : ["--all"],
    );
    for (const arg of restArgs) {
      if (!allowedFlags.has(arg)) {
        throw new CliUsageError(
          `Unexpected argument for daemon ${subcommand}: ${arg}`,
        );
      }
    }
    if (restArgs.includes("--all") && options.port !== undefined) {
      throw new CliUsageError("Pass either --port <p> or --all, not both");
    }
    return {
      kind: "meta",
      options,
      command: "daemon",
      subcommand,
      args: restArgs,
    };
  }

  if (command === "instance" || command === "browser") {
    const subcommand = args[0];
    if (
      subcommand !== "list" &&
      subcommand !== "use" &&
      subcommand !== "current" &&
      subcommand !== "default"
    ) {
      throw new CliUsageError(
        `Usage: browsermcp ${command} list | use <id|label> | default [<id|label> | --clear] | current`,
      );
    }
    const restArgs = args.slice(1);
    if (subcommand === "use" && !restArgs[0]) {
      throw new CliUsageError(
        `Missing instance ID or label. Usage: browsermcp ${command} use <id|label>`,
      );
    }
    if (subcommand === "default") {
      const hasClear = restArgs.includes("--clear");
      const positional: string[] = [];
      for (const arg of restArgs) {
        if (arg === "--clear") continue;
        if (arg.startsWith("-")) {
          throw new CliUsageError(
            `Unknown flag for ${command} default: ${arg}. Usage: browsermcp ${command} default [<id|label> | --clear]`,
          );
        }
        positional.push(arg);
      }
      if (hasClear && positional.length > 0) {
        throw new CliUsageError(
          "Pass either an instance ID/label or --clear, not both",
        );
      }
      if (positional.length > 1) {
        throw new CliUsageError(
          `Usage: browsermcp ${command} default [<id|label> | --clear]`,
        );
      }
    }
    return {
      kind: "meta",
      options,
      command: "instance",
      subcommand,
      args: restArgs,
    };
  }

  if (command === "batch" || command === "parallel") {
    if (command === "parallel") {
      options.parallel = true;
    }
    const hasStdinFlag =
      options.stdin ||
      args.includes("--stdin") ||
      (args.length === 1 && args[0] === "-");
    const positionalArgs = args.filter(
      (arg) => arg !== "--stdin" && arg !== "-",
    );
    if (hasStdinFlag && positionalArgs.length > 0) {
      throw new CliUsageError(
        `${command} takes either positional command strings or --stdin, not both`,
      );
    }
    if (hasStdinFlag) {
      return {
        kind: "run",
        options,
        input: parseBatchInput(await readStdin()),
      };
    }
    if (positionalArgs.length === 0) {
      throw new CliUsageError(
        `Missing ${command} commands. Pass quoted command strings or use \`${command} --stdin\``,
      );
    }
    const steps = positionalArgs
      .flatMap((entry) => splitBatchPositionalSteps(entry))
      .map((input) => ({ kind: "lines" as const, input }));
    if (steps.length === 0) {
      throw new CliUsageError(`No commands in ${command} input`);
    }
    return { kind: "run", options, input: { kind: "batch", steps } };
  }

  if (command === "eval") {
    const stdinIndex = args.findIndex(
      (arg) => arg === "--stdin" || arg === "-",
    );
    const wantsStdin = options.stdin || stdinIndex !== -1;
    if (wantsStdin) {
      const EVAL_VALUE_FLAGS = new Set([
        "--world",
        "--max",
        "--timeout",
        "--path",
      ]);
      const filtered = args.filter((_, idx) => idx !== stdinIndex);
      const ddIndex = filtered.indexOf("--");
      const beforeDd = ddIndex === -1 ? filtered : filtered.slice(0, ddIndex);
      const afterDd = ddIndex === -1 ? [] : filtered.slice(ddIndex + 1);
      const expanded = expandCommandEqualsFlags(beforeDd);
      const flagTokens: string[] = [];
      const targetTokens: string[] = [];
      for (let i = 0; i < expanded.length; i++) {
        const tok = expanded[i]!;
        if (EVAL_VALUE_FLAGS.has(tok)) {
          flagTokens.push(tok);
          if (i + 1 < expanded.length) {
            flagTokens.push(expanded[++i]!);
          }
        } else if (tok.startsWith("-")) {
          flagTokens.push(tok);
        } else {
          targetTokens.push(tok);
        }
      }
      targetTokens.push(...afterDd);
      const source = (await readStdin()).trimEnd();
      if (!source.trim()) {
        throw new CliUsageError("Empty JavaScript input on stdin for eval");
      }
      return {
        kind: "run",
        options,
        input: {
          kind: "argv",
          argv: ["eval", ...flagTokens, "--", source, ...targetTokens],
        },
      };
    }
    return {
      kind: "run",
      options,
      input: {
        kind: "argv",
        argv: ["eval", ...expandCommandEqualsFlags(args)],
      },
    };
  }

  // If user wrote `browsermcp --full screenshot`, forward `--full` to screenshot instead of treating it as `--no-cap`
  const finalArgs = expandCommandEqualsFlags(args);
  if (
    command === "screenshot" &&
    options.fullFlagBeforeCommand &&
    !finalArgs.includes("--full")
  ) {
    finalArgs.unshift("--full");
    options.full = false;
  }

  return {
    kind: "run",
    options,
    input: {
      kind: "argv",
      argv: [command, ...finalArgs],
    },
  };
}

export async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
