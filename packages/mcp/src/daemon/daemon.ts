import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import net from "node:net";
import WebSocket from "ws";

import {
  RELAY_PORTS,
  RELAY_PROTOCOL_VERSION,
  RelayPaths,
  type RelayStatus,
} from "@browsermcp/protocol";

import {
  CLIENT_PROTOCOL_VERSION,
  type ClientHello,
  type CommandEngine,
  type CreateCommandEngine,
  type DaemonInfo,
  type DaemonToClientMethods,
  type DaemonWelcome,
  type ExtendedClientToDaemonMethods,
  type InstanceResolutionSource,
  type SessionIO,
  type SessionInfo,
} from "@/contracts";
import { clientDisplayName } from "@/daemon/app-info";
import { loadIdentity } from "@/daemon/identity";
import {
  cleanupStaleStartingFiles,
  fetchStatus,
  isProcessAlive,
  readDaemonInfo,
  removeDaemonInfo,
  writeDaemonInfo,
} from "@/daemon/info";
import {
  daemonInfoPath,
  defaultInstancePath,
  devExtensionIdsPath,
  ensureHome,
  isDefaultRelayPort,
  legacyDefaultDaemonInfoPath,
} from "@/daemon/paths";
import { TaskSessionRegistry } from "@/daemon/session-registry";
import { ApiTokenStore } from "@/relay/api-token";
import { RelayBackend } from "@/relay/backend";
import { RELAY_HOST } from "@/relay/constants";
import {
  allowedExtensionIds,
  extensionIdsFromEnv,
  readDevExtensionIds,
} from "@/relay/extension-ids";
import { createOpenApiHandler } from "@/relay/open-api";
import { RelayServer } from "@/relay/server";
import type { Logger } from "@/utils/log";
import {
  RpcPeer,
  seconds,
  TOOL_CALL_TIMEOUT_MS,
  withTimeout,
} from "@/utils/rpc";
import { compareVersions } from "@/version";

export type DaemonOptions = {
  /** `~/.browsermcp` (or a test's temp directory) */
  home: string;
  /** `--port`: only this port */
  port?: number;
  /** The ports to try in order when there's no `port` (`RELAY_PORTS`; tests pass their own) */
  ports?: readonly number[];
  version: string;
  createEngine: CreateCommandEngine;
  log: Logger;
  /** Exits this long after the last session leaves (10 minutes); `null` or `<= 0` disables idle exit */
  idleExitMs?: number | null;
  /** Keep the daemon alive indefinitely even when no WS clients or sessions are active */
  noIdleExit?: boolean;
  /** Optional environment overrides (used for `BROWSERMCP_API_TOKEN` in tests) */
  env?: NodeJS.ProcessEnv;
  extensionIds?: readonly string[];
  /** How long one `tools/call` may run (`TOOL_CALL_TIMEOUT_MS`) */
  toolCallTimeoutMs?: number;
  /** Override `whenReady()` reconnect grace window (tests) */
  reconnectGraceMs?: number;
  /** Optional process-level `unhandledRejection` counter for diagnostics */
  getUnhandledRejectionCount?: () => number;
};

/** Another daemon already holds the port: this one exits and the thin processes use that one */
export class DaemonAlreadyRunningError extends Error {
  constructor(readonly port: number) {
    super(`A Browser MCP daemon is already running on port ${port}`);
  }
}

export type Daemon = {
  port: number;
  backend: RelayBackend;
  engine: CommandEngine;
  registry: TaskSessionRegistry;
  tokenStore: ApiTokenStore;
  /** Resolves with the reason once the daemon stopped */
  stopped: Promise<string>;
  stop(reason: string): Promise<void>;
};

const IDLE_EXIT_MS = 10 * 60 * 1000;
const SHUTDOWN_BUSY_WAIT_MS = 60_000;
const SHUTDOWN_WAIT_TIMEOUT_MS = SHUTDOWN_BUSY_WAIT_MS + 5_000;

/**
 * The daemon: tries `RELAY_PORTS` (9010, 9011, 9012) in order by default (or only `--port` when specified), skipping ports held by other programs without killing them, writes `daemon.json`, serves the relay, and runs one session per thin/CLI process over `/client`. Exits 10 minutes after the last session leaves (unless `--no-idle-exit`), or when a newer client asks (`POST /shutdown`)
 */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const { home, log } = options;
  ensureHome(home);
  cleanupStaleStartingFiles(home, log);
  const startedAt = Date.now();
  const token = randomBytes(32).toString("base64url");
  const tokenStore = new ApiTokenStore(home, token, options.env);
  const identity = loadIdentity(home);
  const clientSockets = new Set<WebSocket>();
  let draining = false;
  let inFlightRequests = 0;
  const extensionIds = new Set(options.extensionIds ?? allowedExtensionIds());
  // An ID that isn't allowed yet is looked up in the `dev-extension-ids` file, which dev tooling appends to, so a new dev build connects without a config edit (read only on a miss, so ordinary connections cost nothing)
  const allowedExtensions = {
    has(id: string) {
      if (extensionIds.has(id)) {
        return true;
      }
      if (!readDevExtensionIds(devExtensionIdsPath(home)).includes(id)) {
        return false;
      }
      extensionIds.add(id);
      log(`Allowing extension ${id} (dev-extension-ids file)`);
      return true;
    },
  };
  const backend = new RelayBackend({
    daemonVersion: options.version,
    identity,
    log,
    defaultInstanceFile: defaultInstancePath(home),
    ...(options.reconnectGraceMs !== undefined
      ? { reconnectGraceMs: options.reconnectGraceMs }
      : {}),
  });
  const engine = options.createEngine({ backend, log });
  const registry = new TaskSessionRegistry({ engine, backend });
  let idleTimer: NodeJS.Timeout | undefined;
  let idleWatcher: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | null = null;
  let resolveStopped: (reason: string) => void = () => {};
  const stopped = new Promise<string>((resolve) => (resolveStopped = resolve));

  const maybeStartIdleTimer = () => {
    clearTimeout(idleTimer);
    clearTimeout(idleWatcher);
    if (
      stopping ||
      clientSockets.size > 0 ||
      options.noIdleExit ||
      options.idleExitMs === null ||
      (options.idleExitMs !== undefined && options.idleExitMs <= 0)
    ) {
      return;
    }
    const delayMs = options.idleExitMs ?? IDLE_EXIT_MS;
    if (
      engine.activeSessionCount() === 0 &&
      inFlightRequests === 0 &&
      !engine.busy()
    ) {
      idleTimer = setTimeout(() => {
        if (
          clientSockets.size === 0 &&
          engine.activeSessionCount() === 0 &&
          inFlightRequests === 0 &&
          !engine.busy()
        ) {
          void stop("idle");
        } else {
          maybeStartIdleTimer();
        }
      }, delayMs);
      idleTimer.unref?.();
      return;
    }
    // Persistent CLI/API sessions or in-flight HTTP calls keep the daemon alive; watch lightly until idle
    idleWatcher = setTimeout(() => maybeStartIdleTimer(), delayMs);
    idleWatcher.unref?.();
  };

  const onClient = (ws: WebSocket) => {
    ws.on("error", (error) => log("Client socket error:", error));
    if (draining) {
      ws.close(4003, "The daemon is shutting down");
      return;
    }
    const timeout = setTimeout(() => ws.close(1008, "Expected hello"), 10_000);
    ws.once("close", () => clearTimeout(timeout));
    ws.once("message", (data) => {
      clearTimeout(timeout);
      let hello: ClientHello;
      try {
        hello = JSON.parse(data.toString());
      } catch {
        ws.close(1008, "Expected hello");
        return;
      }
      if (hello.type !== "hello" || typeof hello.protocol !== "number") {
        ws.close(1008, "Expected hello");
        return;
      }
      if (hello.protocol > CLIENT_PROTOCOL_VERSION) {
        ws.close(4001, "update-server");
        return;
      }
      // Only IDs of the right shape, from a client that holds the token (`extensionIdsFromEnv` filters them)
      const forwarded = extensionIdsFromEnv({
        BROWSER_MCP_EXTENSION_IDS: Array.isArray(hello.extensionIds)
          ? hello.extensionIds.filter((id) => typeof id === "string").join(",")
          : "",
      });
      for (const id of forwarded) {
        if (!extensionIds.has(id)) {
          extensionIds.add(id);
          log(
            `Allowing extension ${id} (BROWSER_MCP_EXTENSION_IDS of a session)`,
          );
        }
      }

      const clientName = clientDisplayName(hello.client);
      const isControlOnly =
        hello.session?.kind === "cli" &&
        hello.session.persistent === false &&
        !hello.session.id;

      const peerRef: {
        current?: RpcPeer<DaemonToClientMethods, ExtendedClientToDaemonMethods>;
      } = {};
      const io: SessionIO = {
        async readFile(path) {
          const file = await peerRef.current!.request("readFile", { path });
          return {
            name: file.name,
            mimeType: file.mimeType,
            buffer: Buffer.from(file.base64, "base64"),
          };
        },
        async writeFile(path, data, fileOptions) {
          const result = await peerRef.current!.request("writeFile", {
            path,
            base64: data.toString("base64"),
            ...(fileOptions?.exclusive ? { exclusive: true } : {}),
            ...(fileOptions?.mode !== undefined
              ? { mode: fileOptions.mode }
              : {}),
            ...(fileOptions?.dirMode !== undefined
              ? { dirMode: fileOptions.dirMode }
              : {}),
          });
          return result.path;
        },
      };

      let boundSession: SessionInfo | undefined;
      if (!isControlOnly) {
        const kind = hello.session?.kind ?? "mcp";
        const persistent = hello.session?.persistent ?? kind === "cli";
        boundSession = registry.allocate({
          requestedId: hello.session?.id,
          kind,
          mode: hello.session?.mode,
          persistent,
          clientName,
          capabilities: hello.capabilities ?? [],
          instanceId: hello.session?.instanceId,
          windowId: hello.session?.windowId,
          isolation: hello.session?.isolation,
          io,
        });
        if (
          hello.session?.instanceId &&
          backend.findBrowser(hello.session.instanceId)
        ) {
          try {
            engine.setSessionInstance(
              boundSession.id,
              hello.session.instanceId,
            );
          } catch (error) {
            log(
              `Couldn't bind session ${boundSession.id} to instance ${hello.session.instanceId}:`,
              error,
            );
          }
        }
      }

      const callTimeoutMs = options.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS;
      const timeoutMessage = `The call didn't finish within ${seconds(callTimeoutMs)}. The page or the browser may be stuck: try again with fewer steps, or ask the user to check the browser`;

      peerRef.current = new RpcPeer<
        DaemonToClientMethods,
        ExtendedClientToDaemonMethods
      >(
        ws,
        {
          "tools/list": async () => {
            if (!boundSession) {
              throw new Error("No session bound to this connection");
            }
            return { tools: engine.tools(boundSession.id) };
          },
          "tools/call": async (params, context) => {
            if (draining) {
              throw new Error("The Browser MCP daemon is shutting down");
            }
            const targetId = params.sessionId?.trim() || boundSession?.id;
            if (!targetId) {
              throw new Error("No session bound to this connection");
            }
            if (!registry.get(targetId)) {
              registry.allocate({
                requestedId: targetId,
                kind: "mcp",
                mode: params.mode ?? hello.session?.mode,
                persistent: true,
                clientName,
                capabilities: hello.capabilities ?? [],
                instanceId: params.instanceId ?? hello.session?.instanceId,
                windowId: params.windowId ?? hello.session?.windowId,
                isolation: hello.session?.isolation,
                io,
              });
            }
            const callAbort = new AbortController();
            const propagateAbort = () => {
              if (!callAbort.signal.aborted) {
                callAbort.abort(context?.signal.reason);
              }
            };
            context?.signal.addEventListener("abort", propagateAbort, {
              once: true,
            });
            inFlightRequests++;
            try {
              return await withTimeout(
                engine.callTool(targetId, params.name, params.arguments, {
                  io,
                  signal: callAbort.signal,
                  ...(params.instanceId
                    ? { instanceId: params.instanceId }
                    : {}),
                  ...(params.windowId !== undefined
                    ? { windowId: params.windowId }
                    : {}),
                  ...(params.tabId !== undefined
                    ? { tabId: params.tabId }
                    : {}),
                  ...(params.mode ? { mode: params.mode } : {}),
                  ...(params.parallel !== undefined
                    ? { parallel: params.parallel }
                    : {}),
                  ...(params.concurrency !== undefined
                    ? { concurrency: params.concurrency }
                    : {}),
                }),
                callTimeoutMs,
                timeoutMessage,
                {
                  onTimeout: () => callAbort.abort(new Error(timeoutMessage)),
                },
              );
            } finally {
              context?.signal.removeEventListener("abort", propagateAbort);
              inFlightRequests = Math.max(0, inFlightRequests - 1);
            }
          },
          "command/run": async (params, context) => {
            if (draining) {
              throw new Error("The Browser MCP daemon is shutting down");
            }
            const targetId = params.sessionId?.trim() || boundSession?.id;
            if (!targetId) {
              throw new Error("No sessionId specified for command/run");
            }
            const existingBefore = registry.get(targetId);
            if (!existingBefore) {
              registry.allocate({
                requestedId: targetId,
                kind: "cli",
                mode: params.mode ?? hello.session?.mode,
                persistent: true,
                clientName,
                capabilities: params.capabilities ?? hello.capabilities ?? [],
                instanceId: params.instanceId ?? hello.session?.instanceId,
                windowId: params.windowId ?? hello.session?.windowId,
                isolation: hello.session?.isolation,
                io,
              });
            }
            // Do not overwrite shared `session.io` on existing sessions: pass per-call `io` in `RunOptions`
            const callAbort = new AbortController();
            const propagateAbort = () => {
              if (!callAbort.signal.aborted) {
                callAbort.abort(context?.signal.reason);
              }
            };
            context?.signal.addEventListener("abort", propagateAbort, {
              once: true,
            });
            inFlightRequests++;
            try {
              const result = await withTimeout(
                engine.runCommands(targetId, params.commands, {
                  bail: params.bail,
                  io,
                  signal: callAbort.signal,
                  instanceId: params.instanceId,
                  ...(params.windowId !== undefined
                    ? { windowId: params.windowId }
                    : {}),
                  ...(params.tabId !== undefined
                    ? { tabId: params.tabId }
                    : {}),
                  ...(params.mode ? { mode: params.mode } : {}),
                  ...(params.full ? { full: params.full } : {}),
                  ...(params.parallel !== undefined
                    ? { parallel: params.parallel }
                    : {}),
                  ...(params.concurrency !== undefined
                    ? { concurrency: params.concurrency }
                    : {}),
                }),
                callTimeoutMs,
                timeoutMessage,
                {
                  onTimeout: () => callAbort.abort(new Error(timeoutMessage)),
                },
              );
              // Enrich instance context so CLI/AI clearly sees which browser profile handled the command
              const sessionAfter = registry.get(targetId);
              const explicitSelector =
                params.instanceId ?? hello.session?.instanceId;
              const resolvedDefault = backend.resolveDefaultBrowser();
              const sessionPinned =
                Boolean(sessionAfter?.instanceId) &&
                (sessionAfter?.instanceSource === undefined ||
                  sessionAfter.instanceSource === "session" ||
                  sessionAfter.instanceSource === "explicit");
              const effectiveSelector =
                result.instanceId ??
                explicitSelector ??
                (sessionPinned ? sessionAfter?.instanceId : undefined) ??
                resolvedDefault?.instanceId;
              const matchedBrowser = effectiveSelector
                ? backend.findBrowser(effectiveSelector)
                : undefined;
              const source: InstanceResolutionSource | undefined =
                result.instanceSource ??
                (explicitSelector
                  ? "explicit"
                  : sessionPinned
                    ? "session"
                    : resolvedDefault?.source);
              const effectiveId =
                matchedBrowser?.effectiveInstanceId ?? effectiveSelector;
              const effectiveLabel =
                result.instanceLabel ??
                matchedBrowser?.label ??
                (effectiveId && resolvedDefault?.instanceId === effectiveId
                  ? resolvedDefault.name
                  : undefined);
              return {
                ...result,
                ...(effectiveId ? { instanceId: effectiveId } : {}),
                ...(effectiveLabel ? { instanceLabel: effectiveLabel } : {}),
                ...(source ? { instanceSource: source } : {}),
              };
            } finally {
              context?.signal.removeEventListener("abort", propagateAbort);
              inFlightRequests = Math.max(0, inFlightRequests - 1);
            }
          },
          "session/new": async (params) => {
            const noWait = Boolean(
              (params as { noWait?: boolean } | undefined)?.noWait,
            );
            if (!noWait && params.instanceId) {
              await backend.whenReady(undefined, {
                browser: params.instanceId,
              });
            } else if (!noWait && !params.id) {
              await backend.whenReady();
            }
            const resolvedDefault = params.instanceId
              ? null
              : backend.resolveDefaultBrowser();
            const existedBefore = Boolean(params.id && registry.get(params.id));
            let resolvedWindowId = params.windowId;
            let resolvedIsolation = params.isolation;
            const info = registry.allocate({
              requestedId: params.id,
              name: params.name,
              groupColor: params.groupColor,
              kind: "cli",
              mode: params.mode ?? hello.session?.mode,
              persistent: true,
              clientName: params.clientName ?? clientName,
              capabilities: hello.capabilities ?? [],
              ...(params.instanceId ? { instanceId: params.instanceId } : {}),
              ...(resolvedWindowId !== undefined
                ? { windowId: resolvedWindowId }
                : {}),
              ...(resolvedIsolation ? { isolation: resolvedIsolation } : {}),
              io,
            });
            if (params.newWindow && resolvedWindowId === undefined) {
              try {
                const created = await backend.nativeCreateWindow({
                  instanceId: params.instanceId ?? resolvedDefault?.instanceId,
                  focused: false,
                  state: "normal",
                  sessionId: info.id,
                  groupTitle: params.name ?? info.group.name,
                  groupColor: params.groupColor,
                });
                resolvedWindowId = created.window.windowId;
                resolvedIsolation ??= "window";
                info.windowId = resolvedWindowId;
                info.isolation = resolvedIsolation;
                if (created.tab) {
                  engine.trackSessionTab?.(info.id, created.tab.tabId, "ai");
                }
              } catch (error) {
                log(
                  `Couldn't create dedicated window for session ${info.id}:`,
                  error,
                );
                if (!existedBefore) {
                  await engine.closeSession(info.id, { reason: "ended" });
                  registry.forget(info.id);
                }
                throw error;
              }
            }
            if (params.instanceId && backend.findBrowser(params.instanceId)) {
              try {
                engine.setSessionInstance(info.id, params.instanceId);
              } catch (error) {
                log(
                  `Couldn't bind session ${info.id} to instance ${params.instanceId}:`,
                  error,
                );
                if (!existedBefore) {
                  await engine.closeSession(info.id, { reason: "ended" });
                  registry.forget(info.id);
                }
                throw error;
              }
            }
            const summary = registry.get(info.id)!;
            const effectiveInstanceId =
              summary.instanceId ?? resolvedDefault?.instanceId;
            const matched = effectiveInstanceId
              ? backend.findBrowser(effectiveInstanceId)
              : undefined;
            const instanceSource: InstanceResolutionSource | undefined =
              params.instanceId ? "explicit" : resolvedDefault?.source;
            const instanceLabel = matched?.label ?? resolvedDefault?.name;
            return {
              ...summary,
              ...(effectiveInstanceId
                ? { instanceId: effectiveInstanceId }
                : {}),
              ...(instanceLabel ? { instanceLabel } : {}),
              ...(instanceSource ? { instanceSource } : {}),
              ...(resolvedWindowId !== undefined
                ? { windowId: resolvedWindowId }
                : {}),
              ...(resolvedIsolation ? { isolation: resolvedIsolation } : {}),
            };
          },
          "session/list": async () => ({
            sessions: registry.list(),
          }),
          "session/info": async (params) => {
            const targetId = params.sessionId?.trim() || boundSession?.id;
            if (!targetId) {
              throw new Error("No session specified");
            }
            const summary = registry.get(targetId);
            if (!summary) {
              throw new Error(`No such session: ${targetId}`);
            }
            return summary;
          },
          "session/close": async (params) => {
            if (params.all) {
              const current = registry.list();
              const closed: string[] = [];
              let closedTabs = 0;
              let ungroupedTabs = 0;
              // Close sessions concurrently across instances so one slow browser never blocks healthy ones
              const settled = await Promise.allSettled(
                current.map(async (session) => {
                  const result = await engine.closeSession(session.id, {
                    reason: "ended",
                  });
                  registry.forget(session.id);
                  return { id: session.id, result };
                }),
              );
              for (const item of settled) {
                if (item.status === "fulfilled") {
                  closed.push(item.value.id);
                  closedTabs += item.value.result.closedTabIds.length;
                  ungroupedTabs += item.value.result.ungroupedTabIds.length;
                } else {
                  log(
                    "Closing session during session/close --all:",
                    item.reason,
                  );
                }
              }
              maybeStartIdleTimer();
              return { closed, closedTabs, ungroupedTabs };
            }
            const targetId = params.sessionId?.trim() || boundSession?.id;
            if (!targetId || !registry.get(targetId)) {
              return { closed: [], closedTabs: 0, ungroupedTabs: 0 };
            }
            const result = await engine.closeSession(targetId, {
              reason: "ended",
            });
            registry.forget(targetId);
            maybeStartIdleTimer();
            return {
              closed: [targetId],
              closedTabs: result.closedTabIds.length,
              ungroupedTabs: result.ungroupedTabIds.length,
            };
          },
          "instance/list": async (params) => {
            const noWait = Boolean(params?.noWait);
            if (!noWait) {
              await backend.whenReady();
            }
            return {
              instances: backend.browsers(),
              defaultInstance: backend.getDefaultInstance(),
            };
          },
          "instance/use": async (params) => {
            const targetId = params.sessionId?.trim() || boundSession?.id;
            if (!targetId) {
              throw new Error("No session specified");
            }
            await backend.whenReady(undefined, { browser: params.instance });
            if (!registry.get(targetId)) {
              registry.allocate({
                requestedId: targetId,
                kind: "cli",
                mode: hello.session?.mode,
                persistent: true,
                clientName,
                capabilities: hello.capabilities ?? [],
                io,
              });
            }
            // Strictly session-scoped: never mutates ~/.browsermcp/default-instance.json
            const instance = engine.setSessionInstance(
              targetId,
              params.instance,
            );
            return {
              sessionId: targetId,
              instance,
              source: "session" as const,
            };
          },
          "instance/default": async (params) => {
            const action =
              params.action ??
              (params.instance === null || params.instanceId === null
                ? "clear"
                : params.instance !== undefined ||
                    params.instanceId !== undefined
                  ? "set"
                  : "get");
            if (action === "get") {
              if (!params.noWait) {
                await backend.whenReady();
              }
              return {
                defaultInstance: backend.getDefaultInstance(),
                instances: backend.browsers(),
              };
            }
            if (action === "clear") {
              const defaultInstance = await backend.setDefaultInstance(null, {
                updatedBy: params.updatedBy ?? "cli",
              });
              return {
                defaultInstance,
                instances: backend.browsers(),
              };
            }
            const target = params.instance ?? params.instanceId ?? null;
            if (!target || !target.trim()) {
              throw new Error(
                "Missing instance ID or label for instance/default",
              );
            }
            if (!params.noWait) {
              await backend.whenReady(undefined, { browser: target });
            }
            const defaultInstance = await backend.setDefaultInstance(target, {
              updatedBy: params.updatedBy ?? "cli",
            });
            return {
              defaultInstance,
              instances: backend.browsers(),
            };
          },
        },
        {
          onError: (error) => log("Client RPC socket error:", error),
        },
      );

      const sessionSummary = boundSession
        ? registry.get(boundSession.id)
        : undefined;
      const targetInstanceSelector =
        sessionSummary?.instanceId ??
        boundSession?.instanceId ??
        hello.session?.instanceId;
      const resolvedBrowser = targetInstanceSelector
        ? backend.findBrowser(targetInstanceSelector)
        : undefined;
      const resolvedDefault = backend.resolveDefaultBrowser();
      const resolvedInstanceId =
        resolvedBrowser?.effectiveInstanceId ??
        targetInstanceSelector ??
        resolvedDefault?.instanceId;
      const resolvedInstanceLabel =
        resolvedBrowser?.label ??
        (resolvedInstanceId &&
        resolvedDefault?.instanceId === resolvedInstanceId
          ? resolvedDefault.name
          : undefined);
      const resolvedInstanceSource: InstanceResolutionSource | undefined = hello
        .session?.instanceId
        ? "explicit"
        : sessionSummary?.instanceId
          ? "session"
          : resolvedDefault?.source;

      const welcome: DaemonWelcome = {
        type: "welcome",
        protocol: CLIENT_PROTOCOL_VERSION,
        version: options.version,
        sessionId: boundSession?.id ?? "",
        ...(resolvedInstanceId ? { instanceId: resolvedInstanceId } : {}),
        ...(resolvedInstanceLabel
          ? { instanceLabel: resolvedInstanceLabel }
          : {}),
        ...(resolvedInstanceSource
          ? { instanceSource: resolvedInstanceSource }
          : {}),
        defaultInstance: backend.getDefaultInstance(),
      };
      ws.send(JSON.stringify(welcome));

      clientSockets.add(ws);
      clearTimeout(idleTimer);
      clearTimeout(idleWatcher);
      if (boundSession) {
        log(
          `Session ${boundSession.id} (${boundSession.kind}, ${boundSession.persistent ? "persistent" : "transient"}) opened: ${clientName} (${hello.client.name} ${hello.client.version ?? ""}, client ${hello.version}, pid ${hello.pid})`,
        );
      }

      ws.on("close", () => {
        clientSockets.delete(ws);
        if (boundSession) {
          const current = registry.getInfo(boundSession.id);
          if (current && !current.persistent && current.io === io) {
            log(`Session ${boundSession.id} closed`);
            registry.forget(boundSession.id);
            engine
              .closeSession(boundSession.id, { reason: "ended" })
              .then(() => maybeStartIdleTimer())
              .catch((error) => {
                log(`Closing session ${boundSession.id}:`, error);
                maybeStartIdleTimer();
              });
            return;
          }
          log(
            `Client disconnected from ${boundSession.persistent ? "persistent " : ""}session ${boundSession.id}`,
          );
        }
        maybeStartIdleTimer();
      });
    });
  };

  const infoFile = daemonInfoPath(home, options.port);
  let boundPort = options.port ?? 0;
  const onApiRequest = createOpenApiHandler({
    version: options.version,
    getPort: () => boundPort,
    startedAt,
    backend,
    engine,
    registry,
    tokenStore,
    log,
    toolCallTimeoutMs: options.toolCallTimeoutMs,
    onActivity: () => maybeStartIdleTimer(),
    onSessionsChanged: () => maybeStartIdleTimer(),
    isDraining: () => draining,
    getUnhandledRejectionCount: options.getUnhandledRejectionCount,
    onRequestStart: () => {
      inFlightRequests++;
    },
    onRequestEnd: () => {
      inFlightRequests = Math.max(0, inFlightRequests - 1);
    },
  });
  const relay = await listenOnFirstFreePort(options, infoFile, {
    token,
    version: options.version,
    extensionIds: allowedExtensions,
    log,
    isDraining: () => draining,
    onRejectedExtension: (id) => backend.noteRejectedExtension(id),
    onExtension: (ws, port) => void backend.acceptExtension(ws, port),
    onCdp: (ws, browserId) => backend.acceptCdp(ws, browserId),
    onClient,
    onApiRequest,
    onShutdown: async () => {
      draining = true;
      const deadline = Date.now() + SHUTDOWN_BUSY_WAIT_MS;
      while ((engine.busy() || inFlightRequests > 0) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // After the response is sent
      setTimeout(() => void stop("replaced by a newer version"), 50);
    },
  });
  const port = relay.port;
  boundPort = port;
  backend.setCdpUrl(
    `ws://${RELAY_HOST}:${port}${RelayPaths.cdp}?token=${encodeURIComponent(token)}`,
  );
  writeDaemonInfo(infoFile, {
    port,
    pid: process.pid,
    version: options.version,
    token,
  });
  if (isDefaultRelayPort(options.port)) {
    const legacyFile = legacyDefaultDaemonInfoPath(home);
    if (legacyFile !== infoFile) {
      const legacyInfo = readDaemonInfo(legacyFile);
      if (
        legacyInfo &&
        (legacyInfo.pid === process.pid || !isProcessAlive(legacyInfo.pid))
      ) {
        rmSync(legacyFile, { force: true });
      }
    }
  }
  log(`Daemon ${options.version} listening on ${RELAY_HOST}:${port}`);
  maybeStartIdleTimer();

  async function stop(reason: string) {
    draining = true;
    stopping ??= (async () => {
      log(`Stopping: ${reason}`);
      clearTimeout(idleTimer);
      clearTimeout(idleWatcher);
      removeDaemonInfo(infoFile);
      for (const ws of clientSockets) {
        ws.close(4003, "The daemon is exiting");
      }
      engine.dispose?.();
      await withTimeout(
        backend.close().catch((error) => log("Closing the backend:", error)),
        4_000,
        "Timed out closing backend",
      ).catch((error) => log(error));
      await withTimeout(
        relay.close(),
        3_000,
        "Timed out closing relay server",
      ).catch((error) => log(error));
      resolveStopped(reason);
    })();
    return stopping;
  }

  return { port, backend, engine, registry, tokenStore, stopped, stop };
}

async function listenOnFirstFreePort(
  options: DaemonOptions,
  infoFile: string,
  serverOptions: Parameters<typeof RelayServer.listen>[1],
): Promise<RelayServer> {
  const ports = options.port ? [options.port] : (options.ports ?? RELAY_PORTS);
  for (const port of ports) {
    const existing = await probeOurDaemon(port, options.home, infoFile);
    if (existing) {
      const takenOver = await handleExistingOurDaemon(
        port,
        options,
        infoFile,
        existing,
      );
      if (!takenOver) {
        options.log(
          `Older daemon on port ${port} did not exit in time; skipping it`,
        );
        continue;
      }
    } else if (await isPortAnswering(port)) {
      options.log(`Port ${port} is held by another program; skipping it`);
      continue;
    }
    try {
      return await RelayServer.listen(port, serverOptions);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
        throw error;
      }
      // Lost a race to another daemon starting at the same moment (which may still be writing daemon.json), or another program.
      // Briefly retry probing if `/browsermcp/status` answers as our product so concurrent cold-start peers never spill onto 9011/9012.
      let raced = await probeOurDaemon(port, options.home, infoFile);
      if (!raced) {
        const status = await fetchStatus(port, 300, { retries: 0 });
        if (status) {
          for (let retry = 0; retry < 5 && !raced; retry++) {
            await new Promise((resolve) => setTimeout(resolve, 80));
            raced = await probeOurDaemon(port, options.home, infoFile);
          }
        }
      }
      if (raced) {
        const takenOver = await handleExistingOurDaemon(
          port,
          options,
          infoFile,
          raced,
        );
        if (takenOver) {
          try {
            return await RelayServer.listen(port, serverOptions);
          } catch (retryError) {
            if ((retryError as NodeJS.ErrnoException).code !== "EADDRINUSE") {
              throw retryError;
            }
          }
        }
      }
      options.log(`Port ${port} is held by another program; skipping it`);
    }
  }
  throw new Error(
    `Ports ${ports.join(", ")} are held by other programs. Free one, or pass --port to the MCP server and set the same port in the extension`,
  );
}

type ProbedDaemon = {
  status: RelayStatus;
  info: DaemonInfo;
  sourceFile: string;
};

/**
 * Probes `/browsermcp/status` on `port` and verifies it belongs to this `home` (checking `infoFile`, `daemon.json`, and legacy `daemon-9010.json` tokens via `/client`).
 * Any other program or another home's daemon returns `null` and is never touched.
 */
async function probeOurDaemon(
  port: number,
  home: string,
  infoFile: string,
): Promise<ProbedDaemon | null> {
  const status = await fetchStatus(port, 500, { retries: 1 });
  if (!status) {
    return null;
  }
  const candidateFiles = [
    ...new Set([
      infoFile,
      daemonInfoPath(home),
      ...(isDefaultRelayPort(port)
        ? [legacyDefaultDaemonInfoPath(home)]
        : [daemonInfoPath(home, port)]),
    ]),
  ];
  const seenTokens = new Set<string>();
  for (const file of candidateFiles) {
    const info = readDaemonInfo(file);
    if (
      !info ||
      info.port !== port ||
      info.pid !== status.pid ||
      seenTokens.has(info.token)
    ) {
      continue;
    }
    seenTokens.add(info.token);
    if (await opensClient(port, info.token)) {
      return { status, info, sourceFile: file };
    }
  }
  return null;
}

/**
 * If an existing daemon of ours is running on `port`:
 * - Same or newer version & compatible protocol: self-heals `infoFile` and throws `DaemonAlreadyRunningError` so callers reuse it cleanly.
 * - Older version or older protocol: sends `POST /shutdown` to gracefully drain and returns whether it exited so we can take over `port`.
 */
async function handleExistingOurDaemon(
  port: number,
  options: DaemonOptions,
  infoFile: string,
  existing: ProbedDaemon,
): Promise<boolean> {
  const needsReplace =
    compareVersions(options.version, existing.status.version) > 0 ||
    (typeof existing.status.protocol === "number" &&
      existing.status.protocol < RELAY_PROTOCOL_VERSION);

  if (!needsReplace) {
    const currentInfo = readDaemonInfo(infoFile);
    if (
      existing.sourceFile !== infoFile ||
      !currentInfo ||
      currentInfo.port !== existing.info.port ||
      currentInfo.pid !== existing.info.pid ||
      currentInfo.token !== existing.info.token
    ) {
      writeDaemonInfo(infoFile, existing.info);
      options.log(
        `Self-healed ${infoFile} for running daemon ${existing.status.version} on port ${port} (pid ${existing.status.pid})`,
      );
    }
    if (isDefaultRelayPort(port) && existing.sourceFile !== infoFile) {
      rmSync(existing.sourceFile, { force: true });
    }
    throw new DaemonAlreadyRunningError(port);
  }

  options.log(
    `Draining older daemon ${existing.status.version} (protocol ${existing.status.protocol}, pid ${existing.status.pid}) on port ${port} before taking over with ${options.version}`,
  );
  await fetch(
    `http://${RELAY_HOST}:${port}${RelayPaths.shutdown}?token=${encodeURIComponent(existing.info.token)}`,
    { method: "POST", signal: AbortSignal.timeout(SHUTDOWN_WAIT_TIMEOUT_MS) },
  ).catch(() => {});

  const deadline = Date.now() + SHUTDOWN_WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const status = await fetchStatus(port, 300, { retries: 0 });
    if (!status || status.pid !== existing.status.pid) {
      if (existing.sourceFile !== infoFile) {
        rmSync(existing.sourceFile, { force: true });
      }
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** Whether `/client?token=` accepts the token (closing at once: without a hello, no session starts) */
function opensClient(port: number, token: string): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://${RELAY_HOST}:${port}${RelayPaths.client}?token=${encodeURIComponent(token)}`,
    );
    const done = (accepted: boolean) => {
      clearTimeout(timeout);
      ws.removeAllListeners();
      ws.on("error", () => {});
      ws.terminate();
      resolve(accepted);
    };
    const timeout = setTimeout(() => done(false), 1000);
    ws.once("open", () => done(true));
    ws.once("unexpected-response", () => done(false));
    ws.once("error", () => done(false));
  });
}

/** Whether something accepts connections on the port. Binding alone isn't enough: on macOS a socket on 0.0.0.0 doesn't stop us binding 127.0.0.1 */
function isPortAnswering(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: RELAY_HOST });
    const done = (answering: boolean) => {
      socket.destroy();
      resolve(answering);
    };
    socket.setTimeout(300, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
