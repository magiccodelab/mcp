/**
 * Parses and validates `CommandInput` (`lines`, pre-tokenized `argv`, or `batch` steps)
 * before any step executes. Preserves JS quotes, backslashes, and newlines in `argv`
 * without flattening and re-tokenizing.
 */
import type { CommandDef } from "@/commands/commands";
import { errorMessage, StepError } from "@/commands/output";
import {
  commandName,
  type FlagSpec,
  parseArgs,
  type ParsedArgs,
  parseCommands,
  ParseError,
  type Token,
  tokenize,
} from "@/commands/parser";
import type { CommandInput } from "@/contracts";

export const ECHO_MAX = 300;

const COMMAND_ALIASES: Record<string, string> = {
  goto_url: "goto",
  navigate: "goto",
  nav: "goto",
  open: "goto",
  visit: "goto",
  url: "goto",
  go: "goto",
  js: "eval",
  run: "eval",
  script: "eval",
  execute: "eval",
  exec: "eval",
  evaluate: "eval",
  html: "get",
  text: "get",
  innertext: "get",
  outerhtml: "get",
  innerhtml: "get",
  attr: "get",
  title: "get",
  value: "get",
  box: "get",
  markdown: "get",
  md: "get",
  links: "get",
  meta: "get",
  read: "get",
  tap: "click",
  input: "fill",
  set: "fill",
  write: "type",
  key: "press",
  hotkey: "press",
  sleep: "wait",
  delay: "wait",
  pause: "wait",
  snap: "snapshot",
  aria: "snapshot",
  tree: "snapshot",
  a11y: "snapshot",
  search: "find",
  query: "find",
  grep: "find",
  shot: "screenshot",
  capture: "screenshot",
  screen: "screenshot",
  tabs: "tab",
  switch: "tab",
  refresh: "reload",
  logs: "console",
  errors: "console",
  log: "console",
  network: "requests",
  net: "requests",
  reqs: "requests",
  http: "requests",
  req: "request",
  response: "request",
  cookie: "cookies",
  ls: "storage",
  localstorage: "storage",
  sessionstorage: "storage",
  fetch: "download",
  save: "download",
  dl: "download",
  instances: "instance",
  profile: "instance",
  profiles: "instance",
  sessions: "session",
  win: "window",
  wins: "window",
  windows: "window",
  dlg: "dialog",
  alert: "dialog",
  confirm: "dialog",
  prompt: "dialog",
};

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let curr = Array.from({ length: n + 1 }, () => 0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function suggestCommands(name: string, available: string[]): string[] {
  const lower = name.toLowerCase();
  if (!lower) return [];
  const alias = COMMAND_ALIASES[lower];
  if (alias && available.includes(alias)) return [alias];
  const maxDist = lower.length <= 3 ? 1 : 2;
  const scored: Array<{ cmd: string; dist: number }> = [];
  for (const cmd of available) {
    const dist = levenshtein(lower, cmd.toLowerCase());
    if (dist > 0 && dist <= maxDist) {
      scored.push({ cmd, dist });
    }
  }
  if (!scored.length) return [];
  scored.sort((x, y) => x.dist - y.dist || x.cmd.localeCompare(y.cmd));
  const bestDist = scored[0].dist;
  return scored
    .filter((entry) => entry.dist === bestDist)
    .slice(0, 3)
    .map((entry) => entry.cmd);
}

export type RawStep =
  | { kind: "line"; step: number; source: string }
  | { kind: "argv"; step: number; argv: string[]; source: string };

export type CheckedStep = {
  step: number;
  source: string;
  def: CommandDef;
  args: ParsedArgs;
  echo: string;
};

/** Flattens any `CommandInput` shape into ordered `RawStep` entries. */
export function parseCommandInput(input: CommandInput): RawStep[] {
  const raw: RawStep[] = [];
  const pushLines = (linesInput: string | string[]) => {
    for (const line of parseCommands(linesInput)) {
      raw.push({
        kind: "line",
        step: raw.length + 1,
        source: line.source,
      });
    }
  };
  const pushArgv = (argv: string[]) => {
    if (!argv.length) return;
    raw.push({
      kind: "argv",
      step: raw.length + 1,
      argv,
      source: formatArgvSource(argv),
    });
  };

  if (input.kind === "lines") {
    pushLines(input.input);
  } else if (input.kind === "argv") {
    pushArgv(input.argv);
  } else {
    for (const step of input.steps) {
      if (step.kind === "lines") pushLines(step.input);
      else pushArgv(step.argv);
    }
  }
  return raw;
}

/** Validates every step upfront so syntax or flag errors run zero steps. */
export function checkSteps(
  steps: RawStep[],
  capabilities: readonly string[],
  commandsByName: ReadonlyMap<string, CommandDef>,
  availableCommands: (caps: readonly string[]) => CommandDef[],
): {
  checked: CheckedStep[];
  invalid: Array<{ step: number; command: string; error: string }>;
} {
  const checked: CheckedStep[] = [];
  const invalid: Array<{ step: number; command: string; error: string }> = [];

  for (const raw of steps) {
    const result = checkOne(
      raw,
      capabilities,
      commandsByName,
      availableCommands,
    );
    if (result.ok) checked.push(result.value);
    else invalid.push(result.error);
  }
  return { checked, invalid };
}

function checkOne(
  raw: RawStep,
  capabilities: readonly string[],
  commandsByName: ReadonlyMap<string, CommandDef>,
  availableCommands: (caps: readonly string[]) => CommandDef[],
):
  | { ok: true; value: CheckedStep }
  | { ok: false; error: { step: number; command: string; error: string } } {
  const name =
    raw.kind === "argv" ? (raw.argv[0] ?? "") : commandName(raw.source);
  const def = commandsByName.get(name);
  let echo = !def || def.echo ? name : truncateLine(raw.source, ECHO_MAX);
  try {
    if (!def) {
      const names = availableCommands(capabilities).map((c) => c.name);
      const suggestions = suggestCommands(name, names);
      const hint = suggestions.length
        ? ` Did you mean ${suggestions.map((s) => `\`${s}\``).join(", ")}?`
        : "";
      throw new StepError(
        `Unknown command ${name}.${hint} Commands: ${names.join(", ")}`,
      );
    }
    if (def.capability && !capabilities.includes(def.capability)) {
      throw new StepError(
        `\`${def.name}\` is off. Start @browsermcp/mcp with \`--caps ${def.capability}\` to turn it on`,
      );
    }
    const effectiveFlags: FlagSpec = {
      tab: true,
      "no-retry": false,
      ...def.flags,
    };
    const tokens =
      raw.kind === "argv"
        ? argvToArgTokens(raw.argv.slice(1), effectiveFlags)
        : tokenize(raw.source).slice(1);
    if (def.echo) echo = truncateLine(def.echo(lenientArgs(tokens)), ECHO_MAX);
    const args = parseArgs(name, tokens, effectiveFlags);
    if (args.flags.tab !== undefined) {
      const parsedTab = Number(args.flags.tab);
      if (!Number.isInteger(parsedTab) || parsedTab <= 0) {
        throw new StepError("--tab takes a positive tab ID from `tab list`");
      }
    }
    if (def.echo) echo = truncateLine(def.echo(args), ECHO_MAX);
    checkArgCount(def, args);
    return {
      ok: true,
      value: { step: raw.step, source: raw.source, def, args, echo },
    };
  } catch (error) {
    return {
      ok: false,
      error: { step: raw.step, command: echo, error: errorMessage(error) },
    };
  }
}

const FLAG_SHAPE = /^(--[a-z][a-zA-Z-]*|-[a-z])$/;
const INLINE_FLAG_SHAPE = /^--([a-z][a-zA-Z-]*)=(.*)$/s;

function isKnownFlagToken(arg: string, flagSpec?: FlagSpec): string | null {
  if (!flagSpec) return null;
  const eq = INLINE_FLAG_SHAPE.exec(arg);
  if (eq && eq[1] in flagSpec) return eq[1];
  if (FLAG_SHAPE.test(arg)) {
    const name = arg.replace(/^-+/, "");
    if (name in flagSpec) return name;
  }
  return null;
}

/**
 * Converts pre-tokenized shell arguments (after the command name) into `Token[]`, keeping quotes/escapes verbatim.
 * Tokens after `--`, values of known flags, and non-flag-shaped leading-dash expressions (e.g. `-1 + 2`) are marked quoted;
 * unknown flag-shaped tokens (`--bogus`, `-x`) remain unquoted so `parseArgs` rejects them instead of executing them as code.
 */
export function argvToArgTokens(
  argvArgs: string[],
  flagSpec?: FlagSpec,
): Token[] {
  const tokens: Token[] = [];
  let endOfFlags = false;
  for (let i = 0; i < argvArgs.length; i++) {
    const arg = argvArgs[i];
    if (!endOfFlags && arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (endOfFlags) {
      tokens.push({ text: arg, quoted: true });
      continue;
    }
    const knownFlag = isKnownFlagToken(arg, flagSpec);
    if (knownFlag && flagSpec) {
      tokens.push({ text: arg, quoted: false });
      if (
        !arg.includes("=") &&
        flagSpec[knownFlag] &&
        i + 1 < argvArgs.length
      ) {
        tokens.push({ text: argvArgs[++i], quoted: true });
      }
      continue;
    }
    const matchesFlagShape =
      FLAG_SHAPE.test(arg) || INLINE_FLAG_SHAPE.test(arg);
    if (arg.startsWith("-") && !matchesFlagShape) {
      tokens.push({ text: arg, quoted: true });
      continue;
    }
    tokens.push({ text: arg, quoted: false });
  }
  return tokens;
}

function formatArgvSource(argv: string[]): string {
  return argv
    .map((arg, index) => {
      if (index === 0) return arg;
      if (arg === "" || /[\s"'\\]/.test(arg)) {
        return JSON.stringify(arg);
      }
      return arg;
    })
    .join(" ");
}

function lenientArgs(tokens: Token[]): ParsedArgs {
  const isFlag = (token: Token) => !token.quoted && token.text.startsWith("-");
  return {
    positional: tokens.filter((token) => !isFlag(token)),
    flags: Object.fromEntries(
      tokens
        .filter(isFlag)
        .map((token) => [token.text.replace(/^-+/, ""), true as const]),
    ),
  };
}

function checkArgCount(def: CommandDef, args: ParsedArgs) {
  const max = def.maxArgs ?? 0;
  const count = args.positional.length;
  if (count <= max) return;
  throw new StepError(
    `${def.name} takes ${max === 0 ? "no arguments" : `at most ${max} argument${max > 1 ? "s" : ""}`}, got ${count}. Quote text with spaces in double quotes; run \`help ${def.name}\``,
  );
}

export function truncateLine(text: string, max: number): string {
  const single = text.includes("\n") ? text.replace(/\r?\n\s*/g, " ") : text;
  return single.length > max ? `${single.slice(0, max - 1)}…` : single;
}

export function isSyntaxOrUsageError(error: unknown): boolean {
  return error instanceof ParseError;
}
