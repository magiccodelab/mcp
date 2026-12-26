/** Output limits and the errors written for the model */

/** Default cap per read command */
export const READ_CAP = 10_000;
/** `--max` can raise a read's cap up to this (`--max all`), a little under the response's cap so one such read fits whole with its status lines */
export const READ_CAP_MAX = 75_000;
/** Cap for a whole response. Claude Code refuses MCP results over 25K tokens, and snapshots run about 3 characters per token */
export const RESPONSE_CAP = 80_000;
/** Safety ceiling for `--path`, `--save`, or `--full` exports (avoids `Number.MAX_SAFE_INTEGER + 1024` precision overflow and stays within relay limits) */
export const FILE_OUTPUT_CAP = 30_000_000;
/** Images per response (screenshots); more are left out with a note */
export const MAX_IMAGES = 3;

export type StepErrorOptions = {
  code?: string;
  retryable?: boolean;
  recoveryHint?: string;
};

/** An error whose message is meant for the model as is */
export class StepError extends Error {
  readonly code?: string;
  readonly retryable?: boolean;
  readonly recoveryHint?: string;

  constructor(message: string, options?: StepErrorOptions) {
    super(message);
    this.code = options?.code;
    this.retryable = options?.retryable;
    this.recoveryHint = options?.recoveryHint;
  }
}

export type StructuredErrorInfo = {
  errorCode?: string;
  retryable?: boolean;
  recoveryHint?: string;
};

/** Extracts or infers structured error metadata for CLI `--json` and recovery hints */
export function classifyStepError(
  error: unknown,
  message?: string,
): StructuredErrorInfo {
  const obj =
    typeof error === "object" && error !== null
      ? (error as {
          code?: unknown;
          errorCode?: unknown;
          retryable?: unknown;
          recoveryHint?: unknown;
        })
      : undefined;
  const explicitCode =
    typeof obj?.errorCode === "string"
      ? obj.errorCode
      : typeof obj?.code === "string"
        ? obj.code
        : undefined;
  const explicitRetryable =
    typeof obj?.retryable === "boolean" ? obj.retryable : undefined;
  const explicitHint =
    typeof obj?.recoveryHint === "string" ? obj.recoveryHint : undefined;

  if (explicitCode !== undefined) {
    return {
      errorCode: explicitCode,
      ...(explicitRetryable !== undefined
        ? { retryable: explicitRetryable }
        : {}),
      ...(explicitHint ? { recoveryHint: explicitHint } : {}),
    };
  }

  const msg =
    message ?? (error instanceof Error ? error.message : String(error));
  if (/Timed out after|timed out/i.test(msg)) {
    return {
      errorCode: "TIMEOUT",
      retryable: true,
      recoveryHint: "Retry with a higher --timeout <ms> or check page state",
    };
  }
  if (/paused Browser MCP|Click Resume/i.test(msg)) {
    return {
      errorCode: "PAUSED",
      retryable: true,
      recoveryHint: "Ask the user to click Resume in the extension popup",
    };
  }
  if (/Waiting for Allow|click Allow/i.test(msg)) {
    return {
      errorCode: "NOT_PAIRED",
      retryable: true,
      recoveryHint: "Ask the user to click Allow in the extension popup",
    };
  }
  if (/No Browser MCP extension|no browser connected|disconnected/i.test(msg)) {
    return {
      errorCode: "BROWSER_DISCONNECTED",
      retryable: true,
      recoveryHint: "Check Chrome extension status or run `browsermcp doctor`",
    };
  }
  if (/There's no tab|tab closed|was released/i.test(msg)) {
    return {
      errorCode: "TAB_NOT_FOUND",
      retryable: false,
      recoveryHint: "Run `tab list` and `tab select <id>`, or `goto <url>`",
    };
  }
  if (/Execution context was destroyed|Cannot find context/i.test(msg)) {
    return {
      errorCode: "EXECUTION_CONTEXT_DESTROYED",
      retryable: true,
      recoveryHint: "Wait for navigation (`wait --load`) and retry",
    };
  }
  if (/Tabs cannot be edited right now|dragging a tab/i.test(msg)) {
    return {
      errorCode: "TRANSIENT_CHROME_LOCK",
      retryable: true,
      recoveryHint: "Chrome is briefly busy; retry in a moment",
    };
  }
  if (
    /requires Chrome debugger \(CDP\)|disabled in strict `native` mode/i.test(
      msg,
    )
  ) {
    return {
      errorCode: "CDP_REQUIRED",
      retryable: false,
      recoveryHint: "Switch to `--mode auto` or `--mode debugger`",
    };
  }
  return {};
}

export type CapResult = {
  text: string;
  truncated: boolean;
  totalChars: number;
};

/** The cap for a read: `--max N`, at most `READ_CAP_MAX`, which `--max all` asks for */
export function readCap(flag: string | true | undefined): number {
  if (flag === undefined || flag === true) return READ_CAP;
  if (flag === "all") return READ_CAP_MAX;
  const value = Number(flag);
  if (!Number.isInteger(value) || value <= 0) {
    throw new StepError(
      `--max takes a number of characters or all (up to ${READ_CAP_MAX.toLocaleString("en-US")}), e.g. --max 2000`,
    );
  }
  return Math.min(value, READ_CAP_MAX);
}

/**
 * Returns the effective character cap for a command:
 * file exports (`--path <non-empty>` or `--save`) and CLI `--full` lift the 10K/75K cap
 * up to `FILE_OUTPUT_CAP`.
 */
export function outputCap(
  max: string | true | undefined,
  pathOrSave: string | true | undefined,
  full = false,
): number {
  if (full) return FILE_OUTPUT_CAP;
  if (
    pathOrSave === true ||
    (typeof pathOrSave === "string" && pathOrSave.trim().length > 0)
  ) {
    return FILE_OUTPUT_CAP;
  }
  return readCap(max);
}

/** Cuts text to `max` characters at a nearby line break and returns truncation metadata */
export function capWithMeta(
  text: string,
  max: number,
  hint = 'narrow it with `find "<text>"`, a target (`snapshot <target>`), `--depth N` or `-i`, or use --path <file> / --save to export completely',
): CapResult {
  if (text.length <= max) {
    return { text, truncated: false, totalChars: text.length };
  }
  let cut = text.lastIndexOf("\n", max);
  if (cut < max * 0.8) cut = max;
  const all =
    max >= READ_CAP_MAX
      ? ""
      : text.length <= READ_CAP_MAX
        ? "--max all reads all of it, or "
        : `--max all reads the first ${READ_CAP_MAX}, or `;
  return {
    text: `${text.slice(0, cut)}\n… cut at ${cut} of ${text.length} characters: ${all}${hint}`,
    truncated: true,
    totalChars: text.length,
  };
}

/**
 * Cuts text to `max` characters at a line break when there's one nearby, and says how to read all of it or narrow it
 */
export function cap(
  text: string,
  max: number,
  hint = 'narrow it with `find "<text>"`, a target (`snapshot <target>`), `--depth N` or `-i`, or use --path <file> / --save to export completely',
): string {
  return capWithMeta(text, max, hint).text;
}

/** Keeps the end of a log (the newest entries) when it's over `max`, returning truncation metadata */
export function capTailWithMeta(
  text: string,
  max: number,
  hint = "add --filter, raise --max all (up to 75,000), or use --path <file> / --save to export completely",
): CapResult {
  if (text.length <= max) {
    return { text, truncated: false, totalChars: text.length };
  }
  let start = text.indexOf("\n", text.length - max);
  if (start < 0) start = text.length - max;
  return {
    text: `… ${start} earlier characters cut; ${hint}\n${text.slice(start + 1)}`,
    truncated: true,
    totalChars: text.length,
  };
}

/** Keeps the end of a log (the newest entries) when it's over `max` */
export function capTail(
  text: string,
  max: number,
  hint = "add --filter, raise --max all (up to 75,000), or use --path <file> / --save to export completely",
): string {
  return capTailWithMeta(text, max, hint).text;
}

/** Turns a Playwright error into one line for the model, without its call log */
export function errorMessage(error: unknown): string {
  if (error instanceof StepError) return error.message;
  const raw = error instanceof Error ? error.message : String(error);
  let message = raw.split("\n")[0] ?? "";
  message = message.replace(
    /^(page|locator|frame|elementHandle|keyboard|mouse|browserContext|cdpSession)\.\w+: /,
    "",
  );
  message = message.replace(/^Error: /, "");
  if (isPageClosedError(error)) {
    return "The tab closed or was released. Run `tab list` and `tab select <id>`, or `goto <url>`";
  }
  if (
    /Cannot access a chrome:\/\/|Cannot access a edge:\/\/|Cannot access contents of url|extensions gallery cannot be scripted|Cannot access a devtools:\/\//i.test(
      message,
    )
  ) {
    return `${message}. Chrome blocks automation on internal/store pages; run \`goto <https://...>\` or \`tab list\` and \`tab select <id>\``;
  }
  if (
    /Execution context was destroyed|Cannot find context with specified id|No execution context/i.test(
      message,
    )
  ) {
    return `${message}. The page navigated or reloaded mid-command; wait with \`wait --load\` or \`wait --quiet 300\` and retry`;
  }
  if (/UNSUPPORTED_IO|not available on HTTP Open API sessions/i.test(message)) {
    return `${message}. Use \`--max all\` (up to ${READ_CAP_MAX}) or \`--offset <N>\` for inline slices, or run via CLI/MCP to write files`;
  }
  return message;
}

/** Playwright's error for a Page that went away: the tab closed, was released, or its target detached (and may be re-attaching as a new Page) */
export function isPageClosedError(error: unknown): boolean {
  return /Target page, context or browser has been closed/.test(
    error instanceof Error ? error.message : String(error),
  );
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Formats a value safely as JSON for `eval` and `cdp` (handles BigInt and circular references) */
export function compactJson(
  value: unknown,
  options?: { pretty?: boolean },
): string {
  if (value === undefined) return "undefined";
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(
      value,
      (_key, val: unknown) => {
        if (typeof val === "bigint") {
          return val.toString();
        }
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) return "[Circular]";
          seen.add(val);
        }
        return val;
      },
      options?.pretty ? 2 : undefined,
    );
    return serialized ?? String(value);
  } catch {
    return String(value);
  }
}
