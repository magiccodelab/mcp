import type {
  BrowserSummary,
  CliRunResult,
  CliStepResult,
  CommandEngine,
  CommandInput,
  CreateCommandEngine,
  RunOptions,
  SessionIO,
  SessionInfo,
  SessionSummary,
  ToolCallOptions,
} from "@/contracts";

type StubSession = SessionInfo & {
  createdAt: number;
  lastCallAt: number;
  currentTabId: number | null;
  tabs: Map<number, "ai" | "user">;
};

/**
 * A `CommandEngine` for testing the daemon and the thin/CLI processes without the real `browser` tool. Its commands support `echo <text>`, `sleep <ms>`, `app`, `session`, `caps`, `pid`, `read <path>`, `write <path> <text>`, `unavailable`, and `tabs`.
 */
export const createStubEngine: CreateCommandEngine = ({ backend }) => {
  const sessions = new Map<string, StubSession>();
  let inFlight = 0;

  const toSummary = (session: StubSession): SessionSummary => ({
    id: session.id,
    name: session.group.name,
    kind: session.kind,
    mode: session.mode ?? (session.kind === "api" ? "native" : "auto"),
    persistent: session.persistent,
    ...(session.instanceId ? { instanceId: session.instanceId } : {}),
    ...(session.windowId !== undefined ? { windowId: session.windowId } : {}),
    ...(session.isolation ? { isolation: session.isolation } : {}),
    ...(session.groupColor ? { groupColor: session.groupColor } : {}),
    currentTabId: session.currentTabId,
    tabs: [...session.tabs.entries()].map(([tabId, origin]) => ({
      tabId,
      origin,
    })),
    lastCallAt: session.lastCallAt,
    createdAt: session.createdAt,
    idleMs: Math.max(0, Date.now() - session.lastCallAt),
  });

  const executeStep = async (
    session: StubSession,
    tokens: string[],
    callOptions?: { io?: SessionIO; signal?: AbortSignal },
  ): Promise<string> => {
    const io = callOptions?.io ?? session.io;
    const signal = callOptions?.signal;
    const [command = "", ...rest] = tokens;
    const argument = rest.join(" ");
    switch (command) {
      case "echo":
        return argument;
      case "sleep":
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("Aborted"),
            );
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            reject(
              signal?.reason instanceof Error
                ? signal.reason
                : new Error("Aborted"),
            );
          };
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, Number(argument));
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        return "slept";
      case "app":
        return `${session.group.id} ${session.group.clientName ?? session.group.name}`;
      case "session":
        return JSON.stringify({
          id: session.id,
          kind: session.kind,
          mode: session.mode,
          persistent: session.persistent,
          instanceId: session.instanceId,
          windowId: session.windowId,
          isolation: session.isolation,
          group: session.group,
        });
      case "caps":
        return session.capabilities.join(",");
      case "pid":
        return String(process.pid);
      case "read": {
        const file = await io.readFile(argument);
        return `${file.name} ${file.mimeType} ${file.buffer.toString()}`;
      }
      case "write": {
        const [path = "", ...content] = rest;
        return await io.writeFile(path, Buffer.from(content.join(" ")));
      }
      case "unavailable":
        return backend.unavailableReason() ?? "available";
      case "tabs":
        return JSON.stringify(backend.tabs());
      default:
        throw new Error(`Unknown stub command: ${command}`);
    }
  };

  const resolveBrowser = (selector: string): BrowserSummary => {
    const browsers = backend.browsers();
    const trimmed = selector.trim();
    const byInstance = browsers.find((b) => b.instanceId === trimmed);
    if (byInstance) return byInstance;
    const byId = browsers.find((b) => b.id === trimmed);
    if (byId) return byId;
    const byLabel = browsers.find(
      (b) => b.label.toLowerCase() === trimmed.toLowerCase(),
    );
    if (byLabel) return byLabel;
    throw new Error(`There's no browser ${JSON.stringify(selector)}`);
  };

  const engine: CommandEngine & { sessions: typeof sessions } = {
    sessions,
    tools: () => [
      {
        name: "browser",
        description: "Stub browser tool",
        inputSchema: {
          type: "object",
          properties: { commands: { type: "string" } },
          required: ["commands"],
        },
      },
    ],
    instructions: () => "Stub instructions",
    openSession: (session) => {
      const now = Date.now();
      sessions.set(session.id, {
        ...session,
        mode: session.mode ?? (session.kind === "api" ? "native" : "auto"),
        createdAt: now,
        lastCallAt: now,
        currentTabId: null,
        tabs: new Map(),
      });
    },
    updateSessionIO: (sessionId: string, io: SessionIO) => {
      const session = sessions.get(sessionId);
      if (session) {
        session.io = io;
      }
    },
    closeSession: async (sessionId) => {
      const session = sessions.get(sessionId);
      sessions.delete(sessionId);
      const closedTabIds: number[] = [];
      const ungroupedTabIds: number[] = [];
      if (session) {
        for (const [tabId, origin] of session.tabs) {
          if (origin === "ai") {
            closedTabIds.push(tabId);
          } else {
            ungroupedTabIds.push(tabId);
          }
        }
      }
      return { closedTabIds, ungroupedTabIds };
    },
    trackSessionTab: (sessionId, tabId, origin) => {
      const session = sessions.get(sessionId);
      if (!session) return;
      if (session.tabs.get(tabId) !== "user") {
        session.tabs.set(tabId, origin);
      }
      session.currentTabId = tabId;
      session.lastCallAt = Date.now();
    },
    untrackSessionTab: (tabId) => {
      for (const session of sessions.values()) {
        session.tabs.delete(tabId);
        if (session.currentTabId === tabId) {
          session.currentTabId = null;
        }
      }
    },
    touchSession: (sessionId) => {
      const session = sessions.get(sessionId);
      if (session) {
        session.lastCallAt = Date.now();
      }
    },
    listSessions: () => [...sessions.values()].map(toSummary),
    getSession: (sessionId) => {
      const session = sessions.get(sessionId);
      return session ? toSummary(session) : undefined;
    },
    activeSessionCount: () => sessions.size,
    setSessionInstance: (sessionId, instance) => {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error(`No session ${sessionId}`);
      }
      const browser = resolveBrowser(instance);
      session.instanceId = browser.instanceId;
      return browser;
    },
    busy: () => inFlight > 0,
    async callTool(sessionId, _name, args, options?: ToolCallOptions) {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error(`No session ${sessionId}`);
      }
      session.lastCallAt = Date.now();
      inFlight++;
      try {
        const tokens = String(args?.commands ?? "").split(" ");
        const text = await executeStep(session, tokens, {
          io: options?.io,
          signal: options?.signal,
        });
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          isError: true,
        };
      } finally {
        inFlight--;
      }
    },
    async runCommands(
      sessionId: string,
      input: CommandInput,
      options?: RunOptions,
    ): Promise<CliRunResult> {
      const session = sessions.get(sessionId);
      if (!session) {
        throw new Error(`No session ${sessionId}`);
      }
      if (options?.instanceId) {
        session.instanceId = options.instanceId;
      }
      if (options?.mode) {
        session.mode = options.mode;
      }
      session.lastCallAt = Date.now();
      inFlight++;
      try {
        const rawSteps: Array<{ command: string; tokens: string[] }> =
          input.kind === "argv"
            ? [{ command: input.argv.join(" "), tokens: input.argv }]
            : input.kind === "lines"
              ? (Array.isArray(input.input)
                  ? input.input
                  : input.input.split(/\r?\n/)
                )
                  .map((line) => line.trim())
                  .filter(Boolean)
                  .map((line) => ({ command: line, tokens: line.split(" ") }))
              : input.steps.flatMap((step) =>
                  step.kind === "argv"
                    ? [{ command: step.argv.join(" "), tokens: step.argv }]
                    : step.input
                        .split(/\r?\n/)
                        .map((line) => line.trim())
                        .filter(Boolean)
                        .map((line) => ({
                          command: line,
                          tokens: line.split(" "),
                        })),
                );
        const steps: CliStepResult[] = [];
        let ok = true;
        let firstError: string | undefined;
        for (const [index, step] of rawSteps.entries()) {
          try {
            const output = await executeStep(session, step.tokens, {
              io: options?.io,
              signal: options?.signal,
            });
            steps.push({
              step: index + 1,
              command: step.command,
              ok: true,
              output,
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            ok = false;
            firstError ??= message;
            steps.push({
              step: index + 1,
              command: step.command,
              ok: false,
              error: message,
            });
            if (options?.bail !== false) {
              break;
            }
          }
        }
        return {
          ok,
          sessionId: session.id,
          ...(session.instanceId ? { instanceId: session.instanceId } : {}),
          steps,
          ...(firstError ? { error: firstError } : {}),
          exitCode: ok ? 0 : 1,
        };
      } finally {
        inFlight--;
      }
    },
  };
  return engine;
};
