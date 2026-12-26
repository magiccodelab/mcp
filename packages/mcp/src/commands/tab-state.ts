/**
 * What the engine keeps per tab while it's claimed: console messages with page errors, requests (500 each), the open dialog and raw CDP state. A tab's Page object changes when it's released and claimed again, so the buffers follow the Page.
 */
import type {
  CDPSession,
  ConsoleMessage,
  Dialog,
  Page,
  Request,
  Response,
} from "playwright-core";

export const BUFFER_SIZE = 500;
/** How long a step a dialog interrupted may take to finish once the dialog is answered (it's usually waiting for a navigation) */
const ABANDONED_WAIT_MS = 10_000;
/** Bounded timeout for expanding `JSHandle@` arguments in console messages */
const CONSOLE_ARGS_TIMEOUT_MS = 300;
const CONSOLE_ARG_PREVIEW_MAX = 200;
const CONSOLE_EXPANDED_MAX = 800;

export type ConsoleEntry = {
  type: string;
  text: string;
  location?: string;
  /** Epoch ms when the message was captured */
  timestamp?: number;
  /** Order across `console` and `uncaught` */
  seq: number;
};
export type RequestEntry = {
  id: number;
  request: Request;
  response?: Response;
  failure?: string;
  resourceType?: string;
  startedAt?: number;
  durationMs?: number;
};

function safeFormatConsoleValue(value: unknown, maxLen: number): string {
  let formatted: string;
  if (typeof value === "string") {
    formatted = JSON.stringify(value);
  } else if (
    value === null ||
    value === undefined ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    formatted = String(value);
  } else {
    try {
      const seen = new WeakSet<object>();
      formatted =
        JSON.stringify(value, (_key, v: unknown) => {
          if (typeof v === "bigint") return `${v}n`;
          if (typeof v === "object" && v !== null) {
            if (seen.has(v)) return "[Circular]";
            seen.add(v);
          }
          return v;
        }) ?? String(value);
    } catch {
      formatted = String(value);
    }
  }
  return formatted.length > maxLen
    ? `${formatted.slice(0, maxLen - 1)}…`
    : formatted;
}

async function expandConsoleArgs(
  message: ConsoleMessage,
  entry: ConsoleEntry,
  timeoutMs = CONSOLE_ARGS_TIMEOUT_MS,
): Promise<void> {
  if (typeof message.args !== "function") return;
  const args = message.args();
  if (!args.length) return;
  const deadline = Date.now() + timeoutMs;
  const resolved: Array<{ preview: string | null; isObjectLike: boolean }> = [];
  for (const arg of args) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      resolved.push({ preview: null, isObjectLike: true });
      continue;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        arg.jsonValue(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), remaining);
          timer.unref?.();
        }),
      ]);
      resolved.push({
        preview: safeFormatConsoleValue(value, CONSOLE_ARG_PREVIEW_MAX),
        isObjectLike: typeof value === "object" && value !== null,
      });
    } catch {
      resolved.push({ preview: null, isObjectLike: true });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const original = entry.text;
  const matches = original.match(/JSHandle@\w+/g) ?? [];
  const candidates =
    matches.length === resolved.length
      ? resolved
      : resolved.filter((item) => item.isObjectLike);

  let updated = original;
  if (matches.length > 0 && candidates.length === matches.length) {
    let idx = 0;
    updated = original.replace(/JSHandle@\w+/g, (token) => {
      const preview = candidates[idx++]?.preview;
      return preview ?? token;
    });
  } else {
    const extras = candidates
      .map((item) => item.preview)
      .filter((preview): preview is string => preview !== null);
    if (!extras.length) return;
    updated = `${original} ${extras.join(" ")}`;
  }
  if (updated === original) return;
  entry.text =
    updated.length > CONSOLE_EXPANDED_MAX
      ? `${updated.slice(0, CONSOLE_EXPANDED_MAX - 1)}…`
      : updated;
}

export type CdpState = {
  session: CDPSession;
  /** Domains `cdp` enabled (`Network.enable` → `Network`), disabled on release */
  enabled: Set<string>;
  /** Events subscribed with `cdp on` */
  subscribed: Set<string>;
  events: { method: string; params: unknown }[];
  /** Methods that set overrides, so release knows what to clear */
  used: Set<string>;
  paused: boolean;
  listeners: Map<string, (params: unknown) => void>;
  /** Script identifiers added via `Page.addScriptToEvaluateOnNewDocument`, removed on release */
  addedScripts?: string[];
};

export class TabState {
  console: ConsoleEntry[] = [];
  /** Uncaught errors (type `uncaught`, with their stacks), apart from `console` so a chatty page doesn't push them out */
  uncaught: ConsoleEntry[] = [];
  private consoleSeq = 0;
  /** Console errors and page errors seen, for "new console errors" notes */
  errorCount = 0;
  /** The newest of them, first line */
  lastError = "";
  requests: RequestEntry[] = [];
  private requestSeq = 0;
  private requestIds = new WeakMap<Request, RequestEntry>();
  dialog: Dialog | null = null;
  /** A step a dialog interrupted, which goes on once the dialog is answered */
  abandoned: Promise<unknown> | null = null;
  cdp: CdpState | null = null;
  /** The internal CDP session (screenshots, focus emulation), not the agent's */
  internalCdp: CDPSession | null = null;
  /** Windows the page opened (`Page.windowOpen`). The extension reports each as `tabOpened` a moment later, counted in `reportedOpens` */
  windowOpens = 0;
  reportedOpens = 0;

  /** Windows the page opened that the extension hasn't reported (yet, or ever: a URL agents may not use) */
  get unreportedOpens() {
    return Math.max(0, this.windowOpens - this.reportedOpens);
  }
  lastUsed = Date.now();
  private disposers: (() => void)[] = [];

  constructor(
    readonly tabId: number,
    readonly page: Page,
  ) {
    const on = <T>(event: string, listener: (value: T) => void) => {
      page.on(event as "console", listener as never);
      this.disposers.push(() =>
        page.off(event as "console", listener as never),
      );
    };
    on<ConsoleMessage>("console", (message) => {
      const location = message.location();
      // Chrome logs the favicon's 404 as an error on many sites; it's never what the agent is after
      if (/\/favicon\.ico(\?|$)/.test(location.url)) return;
      const text = message.text();
      const entry: ConsoleEntry = {
        type: message.type(),
        text,
        location: location.url
          ? `${location.url}:${location.lineNumber + 1}`
          : undefined,
        timestamp: Date.now(),
        seq: ++this.consoleSeq,
      };
      push(this.console, entry);
      if (text.includes("JSHandle@")) {
        void expandConsoleArgs(message, entry);
      }
      if (message.type() === "error") {
        this.errorCount++;
        this.lastError = text.split("\n")[0];
      }
    });
    on<Error>("pageerror", (error) => {
      push(this.uncaught, {
        type: "uncaught",
        text: error.stack || `${error.name}: ${error.message}`,
        timestamp: Date.now(),
        seq: ++this.consoleSeq,
      });
      this.errorCount++;
      this.lastError = `${error.name}: ${error.message}`.split("\n")[0];
    });
    on<Request>("request", (request) => {
      const resourceType =
        typeof request.resourceType === "function"
          ? request.resourceType()
          : undefined;
      const entry: RequestEntry = {
        id: ++this.requestSeq,
        request,
        resourceType,
        startedAt: Date.now(),
      };
      this.requestIds.set(request, entry);
      push(this.requests, entry);
    });
    on<Response>("response", (response) => {
      const entry = this.requestIds.get(response.request());
      if (entry) {
        entry.response = response;
        if (entry.startedAt !== undefined) {
          entry.durationMs = Math.max(0, Date.now() - entry.startedAt);
        }
      }
    });
    on<Request>("requestfailed", (request) => {
      const entry = this.requestIds.get(request);
      if (entry) {
        entry.failure = request.failure()?.errorText ?? "failed";
        if (entry.startedAt !== undefined) {
          entry.durationMs = Math.max(0, Date.now() - entry.startedAt);
        }
      }
    });
    on<Dialog>("dialog", (dialog) => {
      this.dialog = dialog;
    });
    // Track page-opened popups/tabs via Playwright's primary session without opening a duplicate `Page.enable` CDP session
    on<Page>("popup", () => {
      this.windowOpens++;
    });
  }

  /**
   * Probes whether a recorded JS modal dialog is still blocking the page.
   * When the user manually answers a dialog in Chrome, `page.evaluate(() => true)`
   * unblocks immediately; while the modal is open it stays blocked past `probeMs`.
   * This avoids enabling a redundant second `Page.enable` domain on `internalCdp`.
   */
  async isDialogStillOpen(probeMs = 800): Promise<boolean> {
    if (!this.dialog) return false;
    if (this.page.isClosed()) {
      this.dialog = null;
      return false;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const probe = this.page.evaluate(() => true);
      probe.catch(() => {});
      const stillBlocked = await Promise.race([
        probe.then(
          () => false,
          () => false,
        ),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), probeMs);
          timer.unref?.();
        }),
      ]);
      if (!stillBlocked) {
        this.dialog = null;
      }
      return stillBlocked;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Attaches lightweight listeners on the engine's internal CDP session WITHOUT sending
   * a duplicate `Page.enable` (Playwright's primary session already enables `Page`, and
   * calling `Page.enable` again on a second session duplicates every `Page.*` event across
   * the CDP bridge).
   */
  watchCdp(cdp: CDPSession) {
    const onDialogClosed = () => {
      this.dialog = null;
    };
    const onWindowOpen = () => {
      this.windowOpens++;
    };
    cdp.on("Page.javascriptDialogClosed", onDialogClosed);
    cdp.on("Page.windowOpen", onWindowOpen);
    this.disposers.push(() => {
      cdp.off("Page.javascriptDialogClosed", onDialogClosed);
      cdp.off("Page.windowOpen", onWindowOpen);
    });
  }

  /** Waits (a while at most) for the step a dialog interrupted to finish, so it doesn't act on the page during a later call */
  async finishAbandoned(timeoutMs = ABANDONED_WAIT_MS) {
    const step = this.abandoned;
    this.abandoned = null;
    if (!step) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      step.catch(() => {}),
      new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs))),
    ]);
    clearTimeout(timer);
  }

  dispose() {
    for (const dispose of this.disposers) dispose();
    this.disposers = [];
  }
}

function push<T>(buffer: T[], item: T) {
  buffer.push(item);
  if (buffer.length > BUFFER_SIZE)
    buffer.splice(0, buffer.length - BUFFER_SIZE);
}
