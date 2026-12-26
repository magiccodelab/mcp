import { spawn } from "node:child_process";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import WebSocket from "ws";

import {
  RELAY_PROTOCOL_VERSION,
  RelayPaths,
  type RelayStatus,
} from "@browsermcp/protocol";

import {
  type Capability,
  CLIENT_PROTOCOL_VERSION,
  type ClientHello,
  type DaemonInfo,
  type DaemonToClientMethods,
  type DaemonWelcome,
  type DefaultInstanceRecord,
  type ExtendedClientToDaemonMethods,
  type InstanceResolutionSource,
  type SessionMode,
} from "@/contracts";
import {
  cleanupStaleStartingFiles,
  fetchStatus,
  isProcessAlive,
  probeLoopbackStatus,
  readDaemonInfo,
  writeDaemonInfo,
} from "@/daemon/info";
import {
  daemonInfoPath,
  daemonStartLockPath,
  daemonStartingPath,
  isDefaultRelayPort,
  legacyDefaultDaemonInfoPath,
} from "@/daemon/paths";
import type { Logger } from "@/utils/log";
import {
  RpcCallError,
  RpcPeer,
  type RpcHandlers,
  TOOL_CALL_TIMEOUT_MS,
} from "@/utils/rpc";
import { compareVersions } from "@/version";

const RELAY_HOST = "127.0.0.1";
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

function extensionIdsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.BROWSER_MCP_EXTENSION_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => EXTENSION_ID_PATTERN.test(id));
}

export type DaemonClientOptions = {
  home: string;
  /** `--port`: the daemon on this port only */
  port?: number;
  /** Pass `--no-idle-exit` when spawning the daemon */
  noIdleExit?: boolean;
  /** This thin process's version: an older daemon is replaced */
  version: string;
  /** Starts the daemon: `[node, <package>/dist/daemon.js]`; `--port` is appended */
  daemonCommand: string[];
  client(): ClientHello["client"];
  capabilities: Capability[];
  /** Optional task-session preferences sent in `hello.session` */
  session?: ClientHello["session"];
  files: RpcHandlers<DaemonToClientMethods>;
  log: Logger;
  startTimeoutMs?: number;
  /** How long `hello` waits for the daemon's `welcome` (10 s) */
  welcomeTimeoutMs?: number;
  /** How long `tools/call` or `command/run` waits for the daemon's answer */
  toolCallTimeoutMs?: number;
};

/** `daemon.starting.json`: a thin process is starting (or replacing) the daemon with this version */
type DaemonStarting = {
  version: string;
  pid: number;
  at: number;
  owner?: string;
};

let nextClientOwnerId = 1;

/** How long after a newer thin process said it's starting a daemon an older one waits for it, rather than starting its own */
const STARTING_GRACE_MS = 15_000;

const IDEMPOTENT_RPC_METHODS = new Set<string>([
  "tools/list",
  "session/list",
  "session/info",
  "instance/list",
  "daemon/status",
]);

function isIdempotentRpcCall(method: string, params: unknown): boolean {
  if (IDEMPOTENT_RPC_METHODS.has(method)) {
    return true;
  }
  if (method === "command/run") {
    return Boolean(
      params &&
      typeof params === "object" &&
      (params as { idempotent?: unknown }).idempotent === true,
    );
  }
  if (method === "instance/default") {
    const record =
      params && typeof params === "object"
        ? (params as {
            action?: unknown;
            instance?: unknown;
            instanceId?: unknown;
          })
        : {};
    if (record.action === "get") {
      return true;
    }
    return (
      record.action === undefined &&
      record.instance === undefined &&
      record.instanceId === undefined
    );
  }
  return false;
}

/** Whether an RPC error indicates the daemon socket closed or restarted and a safe read call may reconnect and retry once */
export function isReconnectableDaemonError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /^Connection closed(?:\s*\([^)]*\))?$/.test(message) ||
    /daemon is shutting down|daemon is exiting|Closed: 4003|ECONNRESET/i.test(
      message,
    )
  );
}

function isOversizedFrameError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /1009|max payload|message too big|exceeded .*limit/i.test(message);
}

function formatMidCallDisconnectError(method: string, error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error);
  if (isOversizedFrameError(error)) {
    return new Error(
      `The Browser MCP connection closed because ${method} exceeded the WebSocket message size limit (${raw}). Narrow the selector, use \`--path <file>\` / \`--save\`, or read in chunks with \`--offset\` / \`--max\`.`,
    );
  }
  return new Error(
    `The Browser MCP daemon closed during ${method} (${raw}). Because this call may have side effects, it was not retried automatically. Check the tab state (\`tab list\` or \`browsermcp doctor\`), run \`browsermcp daemon restart\` if needed, and retry only if safe.`,
  );
}

type Peer = RpcPeer<ExtendedClientToDaemonMethods, DaemonToClientMethods>;

/**
 * The thin process's connection to the daemon, made on demand: finds the daemon from `daemon.json` and its status, starts one (detached) if none runs, replaces an older one, and reconnects (starting a new daemon if needed) after the daemon goes away. While a newer thin process replaces the daemon, older ones wait for the newer daemon rather than start an old one
 */
export class DaemonClient {
  private readonly ownerId = `${process.pid}-${nextClientOwnerId++}`;
  private peer: Peer | null = null;
  private connecting: Promise<Peer> | null = null;
  private _sessionId: string | undefined;
  private _instanceId: string | undefined;
  private _instanceLabel: string | undefined;
  private _instanceSource: InstanceResolutionSource | undefined;
  private _defaultInstance: DefaultInstanceRecord | undefined;

  constructor(private readonly options: DaemonClientOptions) {}

  /** Task session ID returned by the daemon's `welcome` frame */
  get sessionId(): string | undefined {
    return this._sessionId;
  }

  /** Bound or default browser instance ID returned by the daemon's `welcome` frame */
  get instanceId(): string | undefined {
    return this._instanceId;
  }

  get instanceLabel(): string | undefined {
    return this._instanceLabel;
  }

  get instanceSource(): InstanceResolutionSource | undefined {
    return this._instanceSource;
  }

  get defaultInstance(): DefaultInstanceRecord | undefined {
    return this._defaultInstance;
  }

  async request<M extends keyof ExtendedClientToDaemonMethods & string>(
    method: M,
    params: ExtendedClientToDaemonMethods[M]["params"],
    options?: { timeoutMs?: number; retry?: boolean },
  ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
    const timeoutMs =
      options?.timeoutMs ??
      (method === "tools/call" || method === "command/run"
        ? (this.options.toolCallTimeoutMs ?? TOOL_CALL_TIMEOUT_MS + 30_000)
        : undefined);
    let peer: Peer;
    try {
      peer = await this.connect();
    } catch (error) {
      if (
        options?.retry === false ||
        !isReconnectableDaemonError(error) ||
        /update-server|4001/i.test(
          error instanceof Error ? error.message : String(error),
        )
      ) {
        throw error;
      }
      this.options.log(
        `Daemon connection failed before sending ${method}; reconnecting and retrying once`,
      );
      this.close();
      await sleep(150);
      peer = await this.connect();
    }
    const usedPeer = peer;
    try {
      return await usedPeer.request(method, params, { timeoutMs });
    } catch (error) {
      if (isOversizedFrameError(error)) {
        throw formatMidCallDisconnectError(method, error);
      }
      const isRetryableRpc =
        error instanceof RpcCallError && error.retryable === true;
      if (
        options?.retry === false ||
        (!isReconnectableDaemonError(error) && !isRetryableRpc)
      ) {
        throw error;
      }
      if (!isIdempotentRpcCall(method, params)) {
        throw formatMidCallDisconnectError(method, error);
      }
      this.options.log(
        `Daemon connection dropped during idempotent ${method}; reconnecting and retrying once`,
      );
      // Only close the exact peer that failed so concurrent calls on a freshly reconnected peer are never killed
      if (this.peer === usedPeer) {
        this.close();
      }
      await sleep(150);
      const retryPeer = await this.connect();
      return await retryPeer.request(method, params, { timeoutMs });
    }
  }

  async call<M extends keyof ExtendedClientToDaemonMethods & string>(
    method: M,
    params: ExtendedClientToDaemonMethods[M]["params"],
  ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
    return await this.request(method, params);
  }

  toolsList(): Promise<ExtendedClientToDaemonMethods["tools/list"]["result"]> {
    return this.request("tools/list", {});
  }

  toolsCall(
    name: string,
    args?: Record<string, unknown>,
    meta?: {
      sessionId?: string;
      instanceId?: string;
      windowId?: number;
      tabId?: number;
      mode?: SessionMode;
      parallel?: boolean;
      concurrency?: number;
    },
  ): Promise<ExtendedClientToDaemonMethods["tools/call"]["result"]> {
    return this.request("tools/call", {
      name,
      arguments: args,
      ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta?.instanceId ? { instanceId: meta.instanceId } : {}),
      ...(meta?.windowId !== undefined ? { windowId: meta.windowId } : {}),
      ...(meta?.tabId !== undefined ? { tabId: meta.tabId } : {}),
      ...(meta?.mode ? { mode: meta.mode } : {}),
      ...(meta?.parallel !== undefined ? { parallel: meta.parallel } : {}),
      ...(meta?.concurrency !== undefined
        ? { concurrency: meta.concurrency }
        : {}),
    });
  }

  close() {
    this.peer?.close();
    this.peer = null;
  }

  connect(): Promise<Peer> {
    if (this.peer?.open) {
      return Promise.resolve(this.peer);
    }
    this.connecting ??= this.findOrStart().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async findOrStart(): Promise<Peer> {
    const { log } = this.options;
    let lastError: unknown;
    let markedForReplace = false;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const found = await this.findDaemon();
        if (!found) {
          await this.assertNotSandboxHostCollision();
          if (!(await this.waitForStartingDaemon())) {
            await this.startDaemon();
          }
          continue;
        }
        if (
          compareVersions(this.options.version, found.status.version) > 0 ||
          (typeof found.status.protocol === "number" &&
            found.status.protocol < RELAY_PROTOCOL_VERSION)
        ) {
          log(
            `Replacing the Browser MCP daemon ${found.status.version} (protocol ${found.status.protocol}) with ${this.options.version} (protocol ${RELAY_PROTOCOL_VERSION})`,
          );
          markedForReplace = true;
          await this.replace(found.info);
          continue;
        }
        try {
          this.peer = await this.open(found.info);
          return this.peer;
        } catch (error) {
          lastError = error;
          log("Couldn't connect to the Browser MCP daemon:", error);
        }
      }
      throw new Error(
        `Couldn't start the Browser MCP daemon (see ${this.options.home}/daemon.log)${lastError ? `: ${String(lastError)}` : ""}`,
      );
    } finally {
      if (markedForReplace) {
        this.unmarkStarting();
      }
    }
  }

  private async findDaemon(): Promise<{
    info: DaemonInfo;
    status: RelayStatus;
  } | null> {
    const primaryFile = daemonInfoPath(this.options.home, this.options.port);
    const primaryInfo = readDaemonInfo(primaryFile);
    if (primaryInfo) {
      const status = await fetchStatus(primaryInfo.port);
      if (status && status.pid === primaryInfo.pid) {
        return { info: primaryInfo, status };
      }
    }
    if (isDefaultRelayPort(this.options.port)) {
      const legacyFile = legacyDefaultDaemonInfoPath(this.options.home);
      if (legacyFile !== primaryFile) {
        const legacyInfo = readDaemonInfo(legacyFile);
        if (legacyInfo) {
          const status = await fetchStatus(legacyInfo.port);
          if (status && status.pid === legacyInfo.pid) {
            // Self-heal legacy `daemon-9010.json` into canonical `daemon.json` when same/newer version
            if (
              compareVersions(this.options.version, status.version) <= 0 &&
              (typeof status.protocol !== "number" ||
                status.protocol >= RELAY_PROTOCOL_VERSION)
            ) {
              try {
                writeDaemonInfo(primaryFile, legacyInfo);
                rmSync(legacyFile, { force: true });
              } catch {
                // Best-effort migration
              }
            }
            return { info: legacyInfo, status };
          }
        }
      }
    }
    return null;
  }

  /**
   * Refuses to spawn a fresh daemon and overwrite `~/.browsermcp/daemon.json` when an existing daemon
   * PID is still alive (or loopback syscalls are blocked by a network-isolated sandbox).
   */
  private async assertNotSandboxHostCollision(): Promise<void> {
    const candidateFiles = [
      daemonInfoPath(this.options.home, this.options.port),
      ...(isDefaultRelayPort(this.options.port)
        ? [legacyDefaultDaemonInfoPath(this.options.home)]
        : []),
    ];
    for (const file of new Set(candidateFiles)) {
      const info = readDaemonInfo(file);
      if (!info) {
        continue;
      }
      const probe = await probeLoopbackStatus(info.port, 400);
      if (probe.status && probe.status.pid === info.pid) {
        return;
      }
      if (probe.networkBlocked) {
        throw new Error(
          `Cannot reach Browser MCP daemon on 127.0.0.1:${info.port}: loopback networking appears blocked by a sandbox. Refusing to overwrite ${file}; run outside the network sandbox or use the MCP server.`,
        );
      }
      if (info.pid !== process.pid && isProcessAlive(info.pid)) {
        // Double-check briefly in case the daemon just started or is finishing shutdown
        await sleep(120);
        const recheck = await probeLoopbackStatus(info.port, 400);
        if (recheck.status && recheck.status.pid === info.pid) {
          return;
        }
        if (isProcessAlive(info.pid)) {
          throw new Error(
            `A Browser MCP daemon (pid ${info.pid}) is recorded in ${file} and appears alive, but 127.0.0.1:${info.port} is unreachable from this environment (likely a network-isolated sandbox). Refusing to overwrite ${file}; run outside the sandbox or run \`browsermcp daemon restart\` on the host.`,
          );
        }
      }
    }
  }

  private isOwnStartingRecord(starting: DaemonStarting): boolean {
    if (starting.owner !== undefined) {
      return starting.owner === this.ownerId;
    }
    return (
      starting.pid === process.pid &&
      compareVersions(starting.version, this.options.version) === 0
    );
  }

  /** Waits when another same-version or newer thin process is already starting a daemon (prevents concurrent cold-start split-brain). Resolves whether a daemon appeared */
  private async waitForStartingDaemon(): Promise<boolean> {
    const starting =
      this.readStartingFile(this.startingPath) ??
      this.readStartingFile(this.startLockPath);
    if (
      !starting ||
      this.isOwnStartingRecord(starting) ||
      compareVersions(starting.version, this.options.version) < 0
    ) {
      return false;
    }
    const until = starting.at + STARTING_GRACE_MS;
    if (Date.now() >= until) {
      return false;
    }
    this.options.log(
      `Another Browser MCP daemon (${starting.version}) is starting; waiting for it`,
    );
    while (Date.now() < until) {
      if (await this.findDaemon()) {
        return true;
      }
      // If the peer's starting lock disappeared without a daemon, stop waiting immediately so we can take over
      if (
        !this.readStartingFile(this.startingPath) &&
        !this.readStartingFile(this.startLockPath)
      ) {
        return Boolean(await this.findDaemon());
      }
      await sleep(100);
    }
    return false;
  }

  /** Acquires an exclusive `O_EXCL` cold-start lock so only one client spawns the daemon at a time */
  private acquireStartLock(): boolean {
    const lockPath = this.startLockPath;
    const payload = JSON.stringify({
      version: this.options.version,
      pid: process.pid,
      at: Date.now(),
      owner: this.ownerId,
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        writeFileSync(lockPath, payload, { mode: 0o600, flag: "wx" });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          return true;
        }
        const existing = this.readStartingFile(lockPath);
        if (
          existing &&
          !this.isOwnStartingRecord(existing) &&
          Date.now() < existing.at + STARTING_GRACE_MS
        ) {
          return false;
        }
        rmSync(lockPath, { force: true });
      }
    }
    return false;
  }

  private releaseStartLock() {
    const existing = this.readStartingFile(this.startLockPath);
    if (existing && this.isOwnStartingRecord(existing)) {
      rmSync(this.startLockPath, { force: true });
    }
  }

  /** Starts a daemon and waits until one (it, or another that won the port) answers */
  private async startDaemon() {
    cleanupStaleStartingFiles(this.options.home, this.options.log);
    if (!this.acquireStartLock()) {
      if (await this.waitForStartingDaemon()) {
        return;
      }
      if (!this.acquireStartLock()) {
        return;
      }
    }
    const [command, ...args] = this.options.daemonCommand;
    if (this.options.port && !isDefaultRelayPort(this.options.port)) {
      args.push("--port", String(this.options.port));
    }
    if (this.options.noIdleExit) {
      args.push("--no-idle-exit");
    }
    this.options.log("Starting the Browser MCP daemon");
    this.markStarting();
    const child = spawn(command!, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, BROWSER_MCP_HOME: this.options.home },
    });
    child.unref();
    const deadline = Date.now() + (this.options.startTimeoutMs ?? 15_000);
    try {
      while (Date.now() < deadline) {
        if (await this.findDaemon()) {
          return;
        }
        await sleep(100);
      }
    } finally {
      this.unmarkStarting();
      this.releaseStartLock();
    }
    throw new Error(
      `The Browser MCP daemon didn't start (see ${this.options.home}/daemon.log)`,
    );
  }

  /** Asks an older daemon to exit once no calls are in flight, and waits until it's gone */
  private async replace(info: DaemonInfo) {
    // Write `daemon.starting.json` BEFORE `/shutdown` so older clients never race to respawn an old daemon during the drain window
    this.markStarting();
    await fetch(
      `http://${RELAY_HOST}:${info.port}${RelayPaths.shutdown}?token=${encodeURIComponent(info.token)}`,
      { method: "POST", signal: AbortSignal.timeout(70_000) },
    ).catch(() => {});
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const status = await fetchStatus(info.port, 300);
      if (!status || status.pid !== info.pid) {
        return;
      }
      await sleep(100);
    }
  }

  private get startingPath() {
    return daemonStartingPath(this.options.home, this.options.port);
  }

  private get startLockPath() {
    return daemonStartLockPath(this.options.home, this.options.port);
  }

  private readStartingFile(filePath: string): DaemonStarting | null {
    try {
      const starting = JSON.parse(
        readFileSync(filePath, "utf8"),
      ) as DaemonStarting;
      if (
        typeof starting.version !== "string" ||
        typeof starting.at !== "number"
      ) {
        rmSync(filePath, { force: true });
        return null;
      }
      if (typeof starting.pid === "number" && !isProcessAlive(starting.pid)) {
        rmSync(filePath, { force: true });
        return null;
      }
      return starting;
    } catch {
      return null;
    }
  }

  private markStarting() {
    const starting: DaemonStarting = {
      version: this.options.version,
      pid: process.pid,
      at: Date.now(),
      owner: this.ownerId,
    };
    try {
      const temp = `${this.startingPath}.${this.ownerId}.tmp`;
      writeFileSync(temp, JSON.stringify(starting), { mode: 0o600 });
      renameSync(temp, this.startingPath);
    } catch (error) {
      this.options.log("Couldn't write daemon.starting.json:", error);
    }
  }

  private unmarkStarting() {
    const existing = this.readStartingFile(this.startingPath);
    if (existing && this.isOwnStartingRecord(existing)) {
      rmSync(this.startingPath, { force: true });
    }
  }

  private open(info: DaemonInfo): Promise<Peer> {
    const ws = new WebSocket(
      `ws://${RELAY_HOST}:${info.port}${RelayPaths.client}?token=${encodeURIComponent(info.token)}`,
      { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 },
    );
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        clearTimeout(timeout);
        ws.removeAllListeners();
        ws.on("error", () => {});
        ws.terminate();
        reject(error);
      };
      const timeout = setTimeout(
        () => fail(new Error("The daemon didn't answer hello")),
        this.options.welcomeTimeoutMs ?? 10_000,
      );
      ws.once("error", fail);
      ws.once("unexpected-response", (_req, res) => {
        if (res.statusCode === 503) {
          fail(
            new Error(
              "The Browser MCP daemon is shutting down (HTTP 503). Wait a moment and retry, or run `browsermcp daemon restart`.",
            ),
          );
          return;
        }
        fail(
          new Error(
            `Unexpected HTTP ${res.statusCode ?? "error"} from Browser MCP daemon. Run \`browsermcp doctor\` or \`browsermcp daemon restart\`.`,
          ),
        );
      });
      ws.once("close", (code, reason) => {
        const text = reason.toString();
        if (code === 4001 && text === "update-server") {
          fail(
            new Error(
              "The running Browser MCP daemon is older than this client (protocol mismatch). Run `browsermcp daemon restart` or restart your MCP client to upgrade.",
            ),
          );
          return;
        }
        if (code === 4003) {
          fail(
            new Error(
              "The Browser MCP daemon is shutting down (4003). Retry shortly or run `browsermcp daemon restart`.",
            ),
          );
          return;
        }
        if (code === 1009) {
          fail(
            new Error(
              "Closed: 1009 Message exceeded WebSocket max payload limit",
            ),
          );
          return;
        }
        fail(new Error(`Closed: ${code} ${text}`));
      });
      ws.once("open", () => {
        const hello: ClientHello = {
          type: "hello",
          protocol: CLIENT_PROTOCOL_VERSION,
          version: this.options.version,
          client: this.options.client(),
          capabilities: this.options.capabilities,
          pid: process.pid,
          extensionIds: extensionIdsFromEnv(),
          ...(this.options.session ? { session: this.options.session } : {}),
        };
        ws.send(JSON.stringify(hello));
      });
      ws.once("message", (data) => {
        let welcome: DaemonWelcome | undefined;
        try {
          welcome = JSON.parse(data.toString()) as DaemonWelcome;
        } catch {
          welcome = undefined;
        }
        if (welcome?.type !== "welcome") {
          fail(new Error("The daemon didn't answer hello"));
          return;
        }
        this._sessionId = welcome.sessionId;
        this._instanceId = welcome.instanceId;
        this._instanceLabel = welcome.instanceLabel;
        this._instanceSource = welcome.instanceSource;
        this._defaultInstance = welcome.defaultInstance;
        clearTimeout(timeout);
        ws.removeAllListeners();
        const peer = new RpcPeer(ws, this.options.files);
        ws.on("close", () => {
          if (this.peer === peer) {
            this.peer = null;
          }
          this.options.log("Disconnected from the Browser MCP daemon");
        });
        ws.on("error", () => {});
        this.options.log(
          `Connected to the Browser MCP daemon ${welcome.version} on port ${info.port}`,
        );
        resolve(peer);
      });
    });
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
