import type http from "node:http";
import { z } from "zod";

import {
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  type NativeNetCaptureConfig,
} from "@browsermcp/protocol";

import {
  CLIENT_PROTOCOL_VERSION,
  type BrowserSummary,
  type Capability,
  type CommandEngine,
  type CommandInput,
  type SessionIO,
} from "@/contracts";
import type { TaskSessionRegistry } from "@/daemon/session-registry";
import { type ApiTokenStore, extractBearerToken } from "@/relay/api-token";
import type { RelayBackend } from "@/relay/backend";
import {
  NativeTimeoutError,
  OpenApiError,
  SessionNotFoundError,
} from "@/relay/open-api-errors";
import { buildOpenApiSpec } from "@/relay/openapi-spec";
import type { Logger } from "@/utils/log";
import {
  errorMessage,
  seconds,
  TOOL_CALL_TIMEOUT_MS,
  withTimeout,
} from "@/utils/rpc";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_TIMEOUT_MS = 180_000;

const waitUntilSchema = z.enum(["none", "loading", "complete"]);
const worldSchema = z.enum(["MAIN", "ISOLATED"]);
const interactActionSchema = z.enum([
  "click",
  "input",
  "scroll",
  "query",
  "fetch",
]);
const sessionModeSchema = z.enum(["auto", "native", "debugger"]);
const sessionIsolationSchema = z.enum(["tab-group", "window"]);
const capabilitySchema = z.enum(["cdp"]);
const createWindowStateSchema = z.enum(["normal", "minimized", "maximized"]);
const updateWindowStateSchema = z.enum([
  "normal",
  "minimized",
  "maximized",
  "fullscreen",
]);

const netCaptureConfigSchema = z.object({
  urlPatterns: z.array(z.string().min(1)).min(1),
  maxEntries: z.number().int().min(1).max(500).optional(),
  maxBodyBytes: z
    .number()
    .int()
    .min(1024)
    .max(5 * 1024 * 1024)
    .optional(),
  clearExisting: z.boolean().optional(),
});

const createSessionSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  name: z.string().trim().min(1).max(128).optional(),
  groupTitle: z.string().trim().min(1).max(128).optional(),
  groupColor: z.string().trim().min(1).max(32).optional(),
  clientName: z.string().trim().min(1).max(128).optional(),
  instanceId: z.string().trim().min(1).max(128).optional(),
  windowId: z.number().int().positive().optional(),
  isolation: sessionIsolationSchema.optional(),
  mode: sessionModeSchema.optional(),
  capabilities: z.array(capabilitySchema).optional(),
});

const createTabSchema = z.object({
  url: z.string().min(1).optional(),
  waitUntil: waitUntilSchema.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
  instanceId: z.string().trim().min(1).max(128).optional(),
  windowId: z.number().int().positive().optional(),
  newWindow: z.boolean().optional(),
  active: z.boolean().optional(),
  groupColor: z.string().trim().min(1).max(32).optional(),
  netCapture: netCaptureConfigSchema.optional(),
});

const createWindowSchema = z.object({
  url: z.string().min(1).optional(),
  instanceId: z.string().trim().min(1).max(128).optional(),
  focused: z.boolean().optional(),
  state: createWindowStateSchema.optional(),
  incognito: z.boolean().optional(),
  sessionId: z.string().trim().min(1).max(128).optional(),
  groupTitle: z.string().trim().min(1).max(128).optional(),
  groupColor: z.string().trim().min(1).max(32).optional(),
  left: z.number().int().optional(),
  top: z.number().int().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  waitUntil: waitUntilSchema.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
});

const updateWindowSchema = z.object({
  instanceId: z.string().trim().min(1).max(128).optional(),
  focused: z.boolean().optional(),
  state: updateWindowStateSchema.optional(),
  left: z.number().int().optional(),
  top: z.number().int().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

const closeWindowBodySchema = z.object({
  instanceId: z.string().trim().min(1).max(128).optional(),
  forceAiOnly: z.boolean().optional(),
});

const updateGroupSchema = z.object({
  instanceId: z.string().trim().min(1).max(128).optional(),
  title: z.string().max(128).optional(),
  color: z.string().trim().min(1).max(32).optional(),
  collapsed: z.boolean().optional(),
});

const navigateTabSchema = z.object({
  url: z.string().min(1),
  waitUntil: waitUntilSchema.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
  netCapture: netCaptureConfigSchema.optional(),
});

const reloadTabSchema = z.object({
  bypassCache: z.boolean().optional(),
  waitUntil: waitUntilSchema.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
  netCapture: netCaptureConfigSchema.optional(),
});

const activateTabSchema = z.object({
  focusWindow: z.boolean().optional(),
});

const executeScriptSchema = z.object({
  code: z.string().min(1),
  args: z.array(z.unknown()).optional(),
  world: worldSchema.optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
});

const interactSchema = z.object({
  action: interactActionSchema,
  params: z.record(z.string(), z.unknown()).optional(),
  timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
});

const domQuietSchema = z.union([
  z.number().int().min(0).max(30_000),
  z.object({
    quietMs: z.number().int().min(0).max(30_000),
    selector: z.string().min(1).optional(),
    sinceEpoch: z.number().int().min(0).optional(),
  }),
]);

const waitSchema = z
  .object({
    urlIncludes: z.string().min(1).optional(),
    urlRegex: z
      .string()
      .min(1)
      .refine(
        (pattern) => {
          try {
            new RegExp(pattern);
            return true;
          } catch {
            return false;
          }
        },
        { message: "Invalid regular expression" },
      )
      .optional(),
    selector: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    goneText: z.string().min(1).optional(),
    netCaptureMatch: z.string().min(1).optional(),
    world: worldSchema.optional(),
    domQuiet: domQuietSchema.optional(),
    timeoutMs: z.number().int().min(100).max(MAX_TIMEOUT_MS).optional(),
    pollMs: z.number().int().min(50).max(2_000).optional(),
  })
  .refine(
    (data) =>
      data.urlIncludes !== undefined ||
      data.urlRegex !== undefined ||
      data.selector !== undefined ||
      data.text !== undefined ||
      data.goneText !== undefined ||
      data.netCaptureMatch !== undefined ||
      data.domQuiet !== undefined,
    {
      message:
        "At least one wait condition (urlIncludes, urlRegex, selector, text, goneText, netCaptureMatch, or domQuiet) is required",
    },
  );

const commandInputSchema: z.ZodType<CommandInput> = z.union([
  z.object({
    kind: z.literal("lines"),
    input: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  }),
  z.object({
    kind: z.literal("argv"),
    argv: z.array(z.string()).min(1),
  }),
  z.object({
    kind: z.literal("batch"),
    steps: z
      .array(
        z.union([
          z.object({ kind: z.literal("lines"), input: z.string().min(1) }),
          z.object({
            kind: z.literal("argv"),
            argv: z.array(z.string()).min(1),
          }),
        ]),
      )
      .min(1),
  }),
]);

const runCommandsSchema = z.object({
  commands: z.union([
    z.string().min(1),
    z.array(z.string().min(1)).min(1),
    commandInputSchema,
  ]),
  bail: z.boolean().optional(),
  instanceId: z.string().trim().min(1).max(128).optional(),
  windowId: z.number().int().positive().optional(),
  tabId: z.number().int().positive().optional(),
  showCursor: z.boolean().optional(),
  allowDebugger: z.boolean().optional(),
  parallel: z.boolean().optional(),
  concurrency: z.number().int().min(1).max(32).optional(),
});

const clearCapturesBodySchema = z.object({
  disarm: z.boolean().optional(),
});

const setDefaultInstanceSchema = z.object({
  instanceId: z.string().trim().min(1).max(128).nullable().optional(),
  instance: z.string().trim().min(1).max(128).nullable().optional(),
});

export type OpenApiHandlerOptions = {
  version: string;
  getPort: () => number;
  startedAt: number;
  backend: RelayBackend;
  engine: CommandEngine;
  registry: TaskSessionRegistry;
  tokenStore: ApiTokenStore;
  log: Logger;
  toolCallTimeoutMs?: number;
  onActivity?: () => void;
  onSessionsChanged?: () => void;
  isDraining?: () => boolean;
  getUnhandledRejectionCount?: () => number;
  onRequestStart?: () => void;
  onRequestEnd?: () => void;
};

const API_SESSION_IO: SessionIO = {
  supportsWrite: false,
  async readFile() {
    throw new OpenApiError(
      400,
      "UNSUPPORTED_IO",
      "Local file upload via reverse client RPC is not available on HTTP Open API sessions",
    );
  },
  async writeFile() {
    throw new OpenApiError(
      400,
      "UNSUPPORTED_IO",
      "Local file write via reverse client RPC is not available on HTTP Open API sessions",
    );
  },
};

export function createOpenApiHandler(options: OpenApiHandlerOptions) {
  const {
    version,
    getPort,
    startedAt,
    backend,
    engine,
    registry,
    tokenStore,
    log,
    onActivity,
    onSessionsChanged,
    isDraining,
    getUnhandledRejectionCount,
    onRequestStart,
    onRequestEnd,
  } = options;
  const callTimeoutMs = options.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS;

  const formatInstance = (browser: BrowserSummary, detailed: boolean) => {
    const persistedDefault = backend.getDefaultInstance();
    return {
      instanceId: browser.instanceId,
      name: browser.label,
      connected: browser.connected,
      usable: browser.usable,
      pairing: browser.pairing,
      paused: browser.paused,
      capabilities: browser.capabilities ?? [],
      tabCount: browser.tabs,
      isDefault:
        persistedDefault.instanceId !== null
          ? Boolean(browser.isDefault)
          : browser.default,
      isGlobalDefault: Boolean(browser.isDefault),
      ...(detailed
        ? {
            id: browser.id,
            label: browser.label,
            tabs: browser.tabs,
            default: browser.default,
            ...(browser.lastFocusedAt !== undefined
              ? { lastFocusedAt: browser.lastFocusedAt }
              : {}),
            ...(browser.windowCount !== undefined
              ? { windowCount: browser.windowCount }
              : {}),
            ...(browser.inFlightRequests !== undefined
              ? { inFlightRequests: browser.inFlightRequests }
              : {}),
            ...(browser.attachedTabCount !== undefined
              ? { attachedTabCount: browser.attachedTabCount }
              : {}),
            ...(browser.reconnectCount !== undefined
              ? { reconnectCount: browser.reconnectCount }
              : {}),
            ...(browser.lastPingRttMs !== undefined
              ? { lastPingRttMs: browser.lastPingRttMs }
              : {}),
            ...(browser.wsBufferedBytes !== undefined
              ? { wsBufferedBytes: browser.wsBufferedBytes }
              : {}),
            connectedAt: browser.connectedAt,
          }
        : {}),
    };
  };

  const touchTabOwner = (tabId: number) => {
    for (const session of registry.list()) {
      if (session.tabs.some((t) => t.tabId === tabId)) {
        engine.touchSession?.(session.id);
      }
    }
  };

  return async function handleOpenApiRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    url: URL,
  ): Promise<void> {
    try {
      // Strictly reject cross-origin browser requests on all /api/v1/* endpoints (including empty `Origin:`)
      if (request.headers.origin !== undefined) {
        sendError(
          response,
          new OpenApiError(
            403,
            "FORBIDDEN_ORIGIN",
            "Browser cross-origin requests (with Origin header) are not allowed on /api/v1/*",
          ),
        );
        return;
      }

      onActivity?.();

      const method = (request.method ?? "GET").toUpperCase();
      const pathname = normalizePathname(url.pathname);

      // --- Public read-only endpoints (no Bearer token required) ---

      if (pathname === "/api/v1/health") {
        if (method !== "GET") {
          sendMethodNotAllowed(response, ["GET"]);
          return;
        }
        const browsers = backend.browsers();
        const connectedInstances = browsers.filter((b) => b.connected).length;
        sendJson(response, 200, {
          ok: true,
          product: RELAY_PRODUCT,
          version,
          protocol: RELAY_PROTOCOL_VERSION,
          port: getPort(),
          pid: process.pid,
          uptimeMs: Math.max(0, Date.now() - startedAt),
          connectedInstances,
          activeSessions: engine.activeSessionCount(),
          defaultInstance: backend.getDefaultInstance(),
          resolvedDefault: backend.resolveDefaultBrowser(),
          instances: browsers.map((b) => formatInstance(b, false)),
        });
        return;
      }

      if (pathname === "/api/v1/openapi.json") {
        if (method !== "GET") {
          sendMethodNotAllowed(response, ["GET"]);
          return;
        }
        sendJson(response, 200, buildOpenApiSpec({ version, port: getPort() }));
        return;
      }

      // --- Bearer token authentication for all other /api/v1/* routes ---

      const bearer = extractBearerToken(request.headers.authorization);
      if (!tokenStore.verify(bearer)) {
        response.setHeader("WWW-Authenticate", 'Bearer realm="browsermcp"');
        sendError(
          response,
          new OpenApiError(
            401,
            "UNAUTHORIZED",
            "Missing or invalid Bearer token",
          ),
        );
        return;
      }

      // --- Authenticated routes ---

      const reqAbort = new AbortController();
      const onResponseClose = () => {
        if (!response.writableEnded && !reqAbort.signal.aborted) {
          reqAbort.abort(new Error("HTTP client disconnected"));
        }
      };
      response.once("close", onResponseClose);

      onRequestStart?.();
      try {
        // GET /api/v1/diagnostics (fast by default so `browsermcp doctor` returns immediately)
        if (pathname === "/api/v1/diagnostics") {
          if (method !== "GET") {
            sendMethodNotAllowed(response, ["GET"]);
            return;
          }
          const noWait =
            parseOptionalBool(url.searchParams.get("noWait"), "noWait") ?? true;
          const browser = url.searchParams.get("browser")?.trim() || undefined;
          const maxEvents = parseOptionalNonNegInt(
            url.searchParams.get("maxEvents"),
            "maxEvents",
          );
          if (!noWait) {
            await backend.whenReady(
              undefined,
              browser ? { browser } : undefined,
            );
          }
          const browsers = backend.browsers();
          const extensionDiagnostics = await backend.getDiagnostics({
            browser,
            maxEvents: maxEvents ?? 30,
          });
          sendJson(response, 200, {
            ok: true,
            product: RELAY_PRODUCT,
            version,
            protocol: RELAY_PROTOCOL_VERSION,
            clientProtocol: CLIENT_PROTOCOL_VERSION,
            port: getPort(),
            pid: process.pid,
            uptimeMs: Math.max(0, Date.now() - startedAt),
            draining: Boolean(isDraining?.()),
            unhandledRejections: getUnhandledRejectionCount?.() ?? 0,
            activeSessions: engine.activeSessionCount(),
            defaultInstance: backend.getDefaultInstance(),
            resolvedDefault: backend.resolveDefaultBrowser(),
            instances: browsers.map((b) => formatInstance(b, true)),
            attachedTabs: backend.attachedTabs(),
            extensionDiagnostics,
          });
          return;
        }

        // GET/PUT/DELETE /api/v1/instances/default
        if (pathname === "/api/v1/instances/default") {
          if (method === "GET") {
            const noWait =
              parseOptionalBool(url.searchParams.get("noWait"), "noWait") ??
              false;
            if (!noWait) {
              await backend.whenReady();
            }
            sendJson(response, 200, {
              defaultInstance: backend.getDefaultInstance(),
              resolvedDefault: backend.resolveDefaultBrowser(),
              instances: backend.browsers().map((b) => formatInstance(b, true)),
            });
            return;
          }
          if (method === "PUT") {
            const body = parseWithSchema(
              setDefaultInstanceSchema,
              await readJsonBody(request, false),
            );
            const target =
              body.instanceId !== undefined ? body.instanceId : body.instance;
            if (target === undefined) {
              throw new OpenApiError(
                400,
                "VALIDATION_ERROR",
                "Provide instanceId (or instance) as a string or null",
              );
            }
            if (typeof target === "string") {
              await backend.whenReady(undefined, { browser: target });
            }
            const defaultInstance = await backend.setDefaultInstance(target, {
              updatedBy: "api",
            });
            sendJson(response, 200, {
              defaultInstance,
              resolvedDefault: backend.resolveDefaultBrowser(),
              instances: backend.browsers().map((b) => formatInstance(b, true)),
            });
            return;
          }
          if (method === "DELETE") {
            const defaultInstance = await backend.setDefaultInstance(null, {
              updatedBy: "api",
            });
            sendJson(response, 200, {
              defaultInstance,
              resolvedDefault: backend.resolveDefaultBrowser(),
              instances: backend.browsers().map((b) => formatInstance(b, true)),
            });
            return;
          }
          sendMethodNotAllowed(response, ["GET", "PUT", "DELETE"]);
          return;
        }

        // GET /api/v1/instances
        if (pathname === "/api/v1/instances") {
          if (method !== "GET") {
            sendMethodNotAllowed(response, ["GET"]);
            return;
          }
          const noWait =
            parseOptionalBool(url.searchParams.get("noWait"), "noWait") ??
            false;
          if (!noWait) {
            await backend.whenReady();
          }
          sendJson(response, 200, {
            defaultInstance: backend.getDefaultInstance(),
            resolvedDefault: backend.resolveDefaultBrowser(),
            instances: backend.browsers().map((b) => formatInstance(b, true)),
          });
          return;
        }

        // /api/v1/sessions
        if (pathname === "/api/v1/sessions") {
          if (method === "GET") {
            sendJson(response, 200, { sessions: registry.list() });
            return;
          }
          if (method === "POST") {
            const body = parseWithSchema(
              createSessionSchema,
              await readJsonBody(request, true),
            );
            if (body.instanceId) {
              await backend.whenReady(undefined, { browser: body.instanceId });
            }
            const resolvedDefault = body.instanceId
              ? null
              : backend.resolveDefaultBrowser();
            const existedBefore = Boolean(body.id && registry.get(body.id));
            const sessionInfo = registry.allocate({
              requestedId: body.id,
              name: body.name ?? body.groupTitle,
              groupColor: body.groupColor,
              kind: "api",
              mode: body.mode ?? "native",
              persistent: true,
              clientName: body.clientName ?? "browsermcp-api",
              capabilities: (body.capabilities ?? []) as Capability[],
              ...(body.instanceId ? { instanceId: body.instanceId } : {}),
              ...(body.windowId !== undefined
                ? { windowId: body.windowId }
                : {}),
              ...(body.isolation ? { isolation: body.isolation } : {}),
              io: API_SESSION_IO,
            });
            if (body.instanceId && backend.findBrowser(body.instanceId)) {
              try {
                engine.setSessionInstance(sessionInfo.id, body.instanceId);
              } catch (error) {
                log(
                  `Couldn't bind API session ${sessionInfo.id} to instance ${body.instanceId}:`,
                  error,
                );
                if (!existedBefore) {
                  await engine.closeSession(sessionInfo.id, {
                    reason: "ended",
                  });
                  registry.forget(sessionInfo.id);
                }
                throw new OpenApiError(
                  400,
                  "INVALID_INSTANCE",
                  errorMessage(error),
                );
              }
            }
            onSessionsChanged?.();
            const summary = registry.get(sessionInfo.id)!;
            const effectiveInstanceId =
              summary.instanceId ?? resolvedDefault?.instanceId;
            sendJson(response, 201, {
              session: {
                ...summary,
                ...(effectiveInstanceId
                  ? { instanceId: effectiveInstanceId }
                  : {}),
                ...(resolvedDefault?.name && !body.instanceId
                  ? { instanceLabel: resolvedDefault.name }
                  : {}),
                ...(body.instanceId
                  ? { instanceSource: "explicit" as const }
                  : resolvedDefault?.source
                    ? { instanceSource: resolvedDefault.source }
                    : {}),
              },
              ...(resolvedDefault ? { resolvedInstance: resolvedDefault } : {}),
            });
            return;
          }
          sendMethodNotAllowed(response, ["GET", "POST"]);
          return;
        }

        // /api/v1/sessions/:id[/tabs | /commands]
        const sessionSubMatch = pathname.match(
          /^\/api\/v1\/sessions\/([^/]+)(?:\/(tabs|commands))?$/,
        );
        if (sessionSubMatch) {
          const sessionId = decodePathSegment(sessionSubMatch[1]!);
          const sub = sessionSubMatch[2];

          if (!sub) {
            if (method === "GET") {
              const summary = registry.get(sessionId);
              if (!summary) {
                throw new SessionNotFoundError(sessionId);
              }
              sendJson(response, 200, { session: summary });
              return;
            }
            if (method === "DELETE") {
              if (!registry.get(sessionId)) {
                throw new SessionNotFoundError(sessionId);
              }
              const result = await engine.closeSession(sessionId, {
                reason: "ended",
              });
              registry.forget(sessionId);
              onSessionsChanged?.();
              sendJson(response, 200, {
                ok: true,
                closed: [sessionId],
                closedTabs: result.closedTabIds.length,
                ungroupedTabs: result.ungroupedTabIds.length,
                closedTabIds: result.closedTabIds,
                ungroupedTabIds: result.ungroupedTabIds,
              });
              return;
            }
            sendMethodNotAllowed(response, ["GET", "DELETE"]);
            return;
          }

          if (sub === "tabs") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const sessionInfo = registry.getInfo(sessionId);
            const sessionSummary = registry.get(sessionId);
            if (!sessionInfo || !sessionSummary) {
              throw new SessionNotFoundError(sessionId);
            }
            const body = parseWithSchema(
              createTabSchema,
              await readJsonBody(request, true),
            );
            const created = await backend.nativeCreateTab({
              url: body.url,
              session: sessionInfo.group,
              instanceId: body.instanceId ?? sessionSummary.instanceId,
              windowId: body.windowId ?? sessionSummary.windowId,
              newWindow: body.newWindow,
              active: body.active,
              groupColor: body.groupColor ?? sessionInfo.groupColor,
              waitUntil: body.waitUntil,
              timeoutMs: body.timeoutMs,
              netCapture: body.netCapture as NativeNetCaptureConfig | undefined,
              signal: reqAbort.signal,
            });
            // Guard against concurrent DELETE /sessions/:id while tab creation was in flight
            if (!registry.get(sessionId)) {
              await backend.nativeCloseTab(created.tab.tabId).catch(() => {});
              throw new SessionNotFoundError(sessionId);
            }
            engine.trackSessionTab?.(sessionId, created.tab.tabId, "ai");
            sendJson(response, 201, {
              tab: created.tab,
              redirectChain: created.redirectChain,
            });
            return;
          }

          if (sub === "commands") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const sessionSummary = registry.get(sessionId);
            if (!sessionSummary) {
              throw new SessionNotFoundError(sessionId);
            }
            const body = parseWithSchema(
              runCommandsSchema,
              await readJsonBody(request, false),
            );
            if (
              (sessionSummary.mode ?? "auto") === "native" &&
              body.allowDebugger !== true
            ) {
              throw new OpenApiError(
                409,
                "SESSION_MODE_MISMATCH",
                `Session ${JSON.stringify(sessionId)} is in zero-debugger native mode. Create a session with mode: "auto" or "debugger", or pass allowDebugger: true to run commands.`,
              );
            }
            const commandInput: CommandInput =
              typeof body.commands === "string" || Array.isArray(body.commands)
                ? { kind: "lines", input: body.commands }
                : body.commands;
            const callAbort = new AbortController();
            const propagateAbort = () => {
              if (!callAbort.signal.aborted) {
                callAbort.abort(reqAbort.signal.reason);
              }
            };
            reqAbort.signal.addEventListener("abort", propagateAbort, {
              once: true,
            });
            try {
              const result = await withTimeout(
                engine.runCommands(sessionId, commandInput, {
                  bail: body.bail,
                  io: API_SESSION_IO,
                  instanceId: body.instanceId,
                  ...(body.windowId !== undefined
                    ? { windowId: body.windowId }
                    : {}),
                  ...(body.tabId !== undefined ? { tabId: body.tabId } : {}),
                  showCursor: body.showCursor ?? false,
                  ...(body.parallel !== undefined
                    ? { parallel: body.parallel }
                    : {}),
                  ...(body.concurrency !== undefined
                    ? { concurrency: body.concurrency }
                    : {}),
                  signal: callAbort.signal,
                  mode:
                    body.allowDebugger === true &&
                    sessionSummary.mode === "native"
                      ? "debugger"
                      : sessionSummary.mode,
                }),
                callTimeoutMs,
                `The call didn't finish within ${seconds(callTimeoutMs)}`,
                {
                  onTimeout: () =>
                    callAbort.abort(
                      new Error(
                        `The call didn't finish within ${seconds(callTimeoutMs)}`,
                      ),
                    ),
                },
              );
              sendJson(response, 200, result);
              return;
            } finally {
              reqAbort.signal.removeEventListener("abort", propagateAbort);
            }
          }
        }

        // /api/v1/windows
        if (pathname === "/api/v1/windows") {
          if (method === "GET") {
            const instanceId =
              url.searchParams.get("instanceId")?.trim() || undefined;
            const populateTabs = parseOptionalBool(
              url.searchParams.get("populateTabs"),
              "populateTabs",
            );
            const windows = await backend.nativeListWindows({
              instanceId,
              populateTabs,
            });
            sendJson(response, 200, { windows });
            return;
          }
          if (method === "POST") {
            const body = parseWithSchema(
              createWindowSchema,
              await readJsonBody(request, true),
            );
            const created = await backend.nativeCreateWindow({
              ...body,
              signal: reqAbort.signal,
            });
            if (body.sessionId && created.tab) {
              if (registry.get(body.sessionId)) {
                engine.trackSessionTab?.(
                  body.sessionId,
                  created.tab.tabId,
                  "ai",
                );
              }
            }
            sendJson(response, 201, created);
            return;
          }
          sendMethodNotAllowed(response, ["GET", "POST"]);
          return;
        }

        // /api/v1/windows/:windowId
        const windowMatch = pathname.match(/^\/api\/v1\/windows\/([^/]+)$/);
        if (windowMatch) {
          const windowId = parsePositiveIntParam(windowMatch[1]!, "windowId");
          if (method === "PATCH") {
            const body = parseWithSchema(
              updateWindowSchema,
              await readJsonBody(request, false),
            );
            const result = await backend.nativeUpdateWindow(windowId, body);
            sendJson(response, 200, result);
            return;
          }
          if (method === "DELETE") {
            const instanceIdQuery =
              url.searchParams.get("instanceId")?.trim() || undefined;
            const forceAiOnlyQuery = parseOptionalBool(
              url.searchParams.get("forceAiOnly"),
              "forceAiOnly",
            );
            let bodyOpts: { instanceId?: string; forceAiOnly?: boolean } = {};
            const rawBody = await readJsonBody(request, true);
            if (
              rawBody &&
              typeof rawBody === "object" &&
              Object.keys(rawBody as Record<string, unknown>).length > 0
            ) {
              bodyOpts = parseWithSchema(closeWindowBodySchema, rawBody);
            }
            const result = await backend.nativeCloseWindow(windowId, {
              instanceId: instanceIdQuery ?? bodyOpts.instanceId,
              forceAiOnly: forceAiOnlyQuery ?? bodyOpts.forceAiOnly ?? true,
            });
            for (const closedTabId of result.closedTabIds ?? []) {
              engine.untrackSessionTab?.(closedTabId);
            }
            sendJson(response, 200, { ok: true, windowId, ...result });
            return;
          }
          sendMethodNotAllowed(response, ["PATCH", "DELETE"]);
          return;
        }

        // /api/v1/groups
        if (pathname === "/api/v1/groups") {
          if (method !== "GET") {
            sendMethodNotAllowed(response, ["GET"]);
            return;
          }
          const instanceId =
            url.searchParams.get("instanceId")?.trim() || undefined;
          const windowId = parseOptionalNonNegInt(
            url.searchParams.get("windowId"),
            "windowId",
          );
          const sessionId =
            url.searchParams.get("sessionId")?.trim() || undefined;
          const groups = await backend.nativeListGroups({
            instanceId,
            windowId,
            sessionId,
          });
          sendJson(response, 200, { groups });
          return;
        }

        // /api/v1/groups/:groupId
        const groupMatch = pathname.match(/^\/api\/v1\/groups\/([^/]+)$/);
        if (groupMatch) {
          if (method !== "PATCH") {
            sendMethodNotAllowed(response, ["PATCH"]);
            return;
          }
          const groupId = parsePositiveIntParam(groupMatch[1]!, "groupId");
          const body = parseWithSchema(
            updateGroupSchema,
            await readJsonBody(request, false),
          );
          const result = await backend.nativeUpdateGroup(groupId, body);
          sendJson(response, 200, result);
          return;
        }

        // GET /api/v1/tabs
        if (pathname === "/api/v1/tabs") {
          if (method !== "GET") {
            sendMethodNotAllowed(response, ["GET"]);
            return;
          }
          const sessionId =
            url.searchParams.get("sessionId")?.trim() || undefined;
          const instanceId =
            url.searchParams.get("instanceId")?.trim() || undefined;
          const tabs = await backend.nativeListTabs({ sessionId, instanceId });
          sendJson(response, 200, { tabs });
          return;
        }

        // /api/v1/tabs/:tabId[/navigate|reload|activate|execute|interact|wait|network/arm|network/captures]
        const tabMatch = pathname.match(
          /^\/api\/v1\/tabs\/([^/]+)(?:\/(navigate|reload|activate|execute|interact|wait|network\/arm|network\/captures))?$/,
        );
        if (tabMatch) {
          const tabId = parseTabIdParam(tabMatch[1]!);
          const action = tabMatch[2];

          if (!action) {
            if (method === "GET") {
              const tab = await backend.nativeGetTab(tabId);
              touchTabOwner(tabId);
              sendJson(response, 200, { tab });
              return;
            }
            if (method === "DELETE") {
              const result = await backend.nativeCloseTab(tabId);
              engine.untrackSessionTab?.(tabId);
              sendJson(response, 200, {
                ok: true,
                closed: result.closed,
                tabId,
              });
              return;
            }
            sendMethodNotAllowed(response, ["GET", "DELETE"]);
            return;
          }

          if (action === "navigate") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const body = parseWithSchema(
              navigateTabSchema,
              await readJsonBody(request, false),
            );
            const result = await backend.nativeNavigateTab(tabId, {
              url: body.url,
              waitUntil: body.waitUntil,
              timeoutMs: body.timeoutMs,
              netCapture: body.netCapture as NativeNetCaptureConfig | undefined,
              signal: reqAbort.signal,
            });
            touchTabOwner(tabId);
            sendJson(response, 200, {
              tab: result.tab,
              redirectChain: result.redirectChain,
            });
            return;
          }

          if (action === "reload") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const body = parseWithSchema(
              reloadTabSchema,
              await readJsonBody(request, true),
            );
            const result = await backend.nativeReloadTab(tabId, {
              bypassCache: body.bypassCache,
              waitUntil: body.waitUntil,
              timeoutMs: body.timeoutMs,
              netCapture: body.netCapture as NativeNetCaptureConfig | undefined,
              signal: reqAbort.signal,
            });
            touchTabOwner(tabId);
            sendJson(response, 200, {
              tab: result.tab,
              redirectChain: result.redirectChain,
            });
            return;
          }

          if (action === "activate") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const body = parseWithSchema(
              activateTabSchema,
              await readJsonBody(request, true),
            );
            const result = await backend.nativeActivateTab(tabId, body);
            touchTabOwner(tabId);
            sendJson(response, 200, { ok: true, tab: result.tab });
            return;
          }

          if (action === "execute") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const body = parseWithSchema(
              executeScriptSchema,
              await readJsonBody(request, false),
            );
            const result = await backend.nativeExecuteScript(tabId, {
              ...body,
              signal: reqAbort.signal,
            });
            touchTabOwner(tabId);
            sendJson(response, 200, { value: result.value });
            return;
          }

          if (action === "interact") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const body = parseWithSchema(
              interactSchema,
              await readJsonBody(request, false),
            );
            const result = await backend.nativeInteract(tabId, {
              ...body,
              signal: reqAbort.signal,
            });
            touchTabOwner(tabId);
            sendJson(response, 200, { value: result.value });
            return;
          }

          if (action === "wait") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const body = parseWithSchema(
              waitSchema,
              await readJsonBody(request, false),
            );
            const result = await backend.nativeWait(tabId, {
              ...body,
              signal: reqAbort.signal,
            });
            touchTabOwner(tabId);
            if (!result.matched) {
              throw new NativeTimeoutError(
                `Timed out waiting for condition on tab ${tabId}`,
                { tab: result.tab },
              );
            }
            sendJson(response, 200, {
              matched: true,
              tab: result.tab,
              ...(result.capture !== undefined
                ? { capture: result.capture }
                : {}),
              ...(result.domQuiet !== undefined
                ? { domQuiet: result.domQuiet }
                : {}),
            });
            return;
          }

          if (action === "network/arm") {
            if (method !== "POST") {
              sendMethodNotAllowed(response, ["POST"]);
              return;
            }
            const body = parseWithSchema(
              netCaptureConfigSchema,
              await readJsonBody(request, false),
            );
            const result = await backend.nativeNetArm(
              tabId,
              body as NativeNetCaptureConfig,
            );
            touchTabOwner(tabId);
            sendJson(response, 200, {
              ok: true,
              armed: result.armed,
              tabId: result.tabId,
            });
            return;
          }

          if (action === "network/captures") {
            if (method === "GET") {
              const pattern = url.searchParams.get("pattern") || undefined;
              const sinceIndex = parseOptionalNonNegInt(
                url.searchParams.get("sinceIndex"),
                "sinceIndex",
              );
              const consume = parseOptionalBool(
                url.searchParams.get("consume"),
                "consume",
              );
              const result = await backend.nativeNetRead(tabId, {
                pattern,
                sinceIndex,
                consume,
              });
              touchTabOwner(tabId);
              sendJson(response, 200, {
                entries: result.entries,
                total: result.total,
              });
              return;
            }
            if (method === "DELETE") {
              const disarmQuery = parseOptionalBool(
                url.searchParams.get("disarm"),
                "disarm",
              );
              let disarmBody: boolean | undefined;
              if (disarmQuery === undefined) {
                const rawBody = await readJsonBody(request, true);
                if (
                  rawBody &&
                  typeof rawBody === "object" &&
                  Object.keys(rawBody as Record<string, unknown>).length > 0
                ) {
                  disarmBody = parseWithSchema(
                    clearCapturesBodySchema,
                    rawBody,
                  ).disarm;
                }
              }
              const result = await backend.nativeNetClear(tabId, {
                disarm: disarmQuery ?? disarmBody,
              });
              touchTabOwner(tabId);
              sendJson(response, 200, {
                ok: true,
                cleared: result.cleared,
                disarmed: result.disarmed,
              });
              return;
            }
            sendMethodNotAllowed(response, ["GET", "DELETE"]);
            return;
          }
        }

        sendError(
          response,
          new OpenApiError(
            404,
            "NOT_FOUND",
            `Unknown endpoint: ${method} ${pathname}`,
          ),
        );
      } finally {
        response.off("close", onResponseClose);
        onRequestEnd?.();
      }
    } catch (error) {
      if (error instanceof OpenApiError) {
        sendError(response, error);
        return;
      }
      log("Open API unhandled error:", error);
      sendError(
        response,
        new OpenApiError(500, "INTERNAL_ERROR", errorMessage(error)),
      );
    }
  };
}

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new OpenApiError(
      400,
      "BAD_REQUEST",
      `Invalid URL segment: ${segment}`,
    );
  }
}

function parseTabIdParam(raw: string): number {
  const decoded = decodePathSegment(raw);
  if (!/^\d+$/.test(decoded)) {
    throw new OpenApiError(400, "INVALID_TAB_ID", `Invalid tabId: ${decoded}`);
  }
  const value = Number.parseInt(decoded, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OpenApiError(400, "INVALID_TAB_ID", `Invalid tabId: ${decoded}`);
  }
  return value;
}

function parsePositiveIntParam(raw: string, name: string): number {
  const decoded = decodePathSegment(raw);
  if (!/^\d+$/.test(decoded)) {
    throw new OpenApiError(400, "INVALID_PARAM", `Invalid ${name}: ${decoded}`);
  }
  const value = Number.parseInt(decoded, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new OpenApiError(400, "INVALID_PARAM", `Invalid ${name}: ${decoded}`);
  }
  return value;
}

function parseOptionalNonNegInt(
  raw: string | null,
  name: string,
): number | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new OpenApiError(
      400,
      "INVALID_QUERY",
      `Query parameter "${name}" must be a non-negative integer`,
    );
  }
  return Number.parseInt(raw, 10);
}

function parseOptionalBool(
  raw: string | null,
  name: string,
): boolean | undefined {
  if (raw === null || raw === "") {
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  throw new OpenApiError(
    400,
    "INVALID_QUERY",
    `Query parameter "${name}" must be true, false, 1, or 0`,
  );
}

async function readJsonBody(
  request: http.IncomingMessage,
  allowEmpty: boolean,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buf =
      typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new OpenApiError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds limit of ${MAX_BODY_BYTES} bytes`,
      );
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    if (allowEmpty) {
      return {};
    }
    throw new OpenApiError(
      400,
      "INVALID_BODY",
      "Request body must be non-empty JSON",
    );
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new OpenApiError(
      400,
      "INVALID_BODY",
      `Invalid JSON request body: ${errorMessage(error)}`,
    );
  }
}

function parseWithSchema<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new OpenApiError(
      400,
      "VALIDATION_ERROR",
      result.error.issues
        .map((issue) =>
          issue.path.length > 0
            ? `${issue.path.join(".")}: ${issue.message}`
            : issue.message,
        )
        .join("; "),
      { issues: result.error.issues },
    );
  }
  return result.data;
}

function sendJson(
  response: http.ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  if (response.writableEnded) return;
  const payload = JSON.stringify(body);
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload, "utf8"),
    "Cache-Control": "no-store",
  });
  response.end(payload);
}

function sendError(response: http.ServerResponse, error: OpenApiError): void {
  sendJson(response, error.statusCode, error.toResponseBody());
}

function sendMethodNotAllowed(
  response: http.ServerResponse,
  allowed: string[],
): void {
  response.setHeader("Allow", allowed.join(", "));
  sendError(
    response,
    new OpenApiError(
      405,
      "METHOD_NOT_ALLOWED",
      `Method not allowed. Allowed: ${allowed.join(", ")}`,
    ),
  );
}
