import {
  type DaemonMessage,
  type DefaultInstanceState,
  type ExtensionEvent,
  type ExtensionMessage,
  type ExtensionRequest,
  LEGACY_PORT,
  LEGACY_SERVER_MESSAGE,
  RELAY_APP_HEARTBEAT_INTERVAL_MS,
  RELAY_APP_SILENCE_TIMEOUT_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  RelayPaths,
  type RelayStatus,
  RelayUpdateReason,
  createPairingNonce,
  isDefaultInstanceSyncMessage,
  isRelayCancelMessage,
} from "@browsermcp/protocol";

import type { ConnectionStatus } from "../types";
import { createStructuredError, extractStructuredError } from "./chrome-retry";
import type { DiagnosticEventInput } from "./diagnostics";
import { createChallenge, getPairingCode } from "./pairing";

export type Hello = Extract<ExtensionMessage, { type: "hello" }>;
export type Welcome = Extract<DaemonMessage, { type: "welcome" }>;

/** How long a probe waits for an answer */
const PROBE_TIMEOUT_MS = 2000;
/** How long a welcomed connection must stay healthy before resetting reconnect backoff */
const STABLE_CONNECTION_MS = 5_000;
/** After something on the legacy port answered HTTP but not WebSockets, how long until trying a WebSocket there again */
const LEGACY_WEBSOCKET_RETRY_MS = 60_000;
/** Exponential reconnect backoff capped at 30s so idle disconnected browsers don't hammer localhost */
const EXT_RECONNECT_DELAYS_MS = [
  1000, 2000, 5000, 10_000, 20_000, 30_000,
] as const;
/** WebSocket send buffer high-water mark (2 MiB) above which high-noise non-structural CDP events are shed */
const DEFAULT_WS_BACKPRESSURE_BYTES = 2 * 1024 * 1024;
/** Minimum interval between backpressure diagnostic entries to avoid log storms */
const BACKPRESSURE_DIAG_INTERVAL_MS = 5_000;
/** High-noise non-structural CDP events safe to shed when WebSocket send buffer backs up */
const DROPPABLE_HIGH_NOISE_CDP_EVENTS = new Set([
  "Network.dataReceived",
  "Network.resourceChangedPriority",
  "Log.entryAdded",
  "Runtime.consoleAPICalled",
]);

/** The close code the extension uses for a daemon whose signature didn't verify */
const UNTRUSTED_CLOSE_CODE = 4900;

export type RelayConnectionOptions = {
  /** The ports to probe, in order (`RELAY_PORTS`, or the one set in storage) */
  getPorts: () => Promise<readonly number[]>;
  /** Where to look for a 0.1.x server: `LEGACY_PORT`, or in development and test builds the one set in storage (the smoke test's fake 0.1.x server) */
  getLegacyPort?: () => Promise<number>;
  createHello: (challenge: string) => Promise<Hello>;
  /** Whether `welcome` signs `challenge`, the port the extension dialed and its `pairingCommitment` with the key it names */
  verifyWelcome: (
    welcome: Welcome,
    challenge: string,
    port: number,
  ) => Promise<boolean>;
  /** Whether the user allowed this daemon key (base64 SPKI). For a key they didn't, the extension exchanges nonces with the daemon for the pairing code */
  isPaired: (publicKey: string) => Promise<boolean>;
  /** The daemon proved its key. Sets the status (`connected`, paired or not). `code`: the six-digit pairing code for a key the user didn't allow yet, else null */
  onWelcome: (
    welcome: Welcome,
    port: number,
    code: string | null,
  ) => Promise<void>;
  onRequest: (
    request: ExtensionRequest,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  setStatus: (status: ConnectionStatus) => Promise<void>;
  /** A 0.1.x server answers on the legacy port, or stopped answering */
  setLegacyServer: (present: boolean) => Promise<void>;
  /** The connection closed, so the daemon's attachments are void */
  onDisconnect: (reason?: string) => void;
  /** Optional hook called whenever the daemon pushes global default browser instance state */
  onDefaultInstance?: (state: DefaultInstanceState) => void;
  /** Optional hook called whenever a reconnect attempt starts after a prior welcomed session */
  onReconnect?: () => void;
  /** Optional diagnostics ring-buffer sink */
  onDiagnostic?: (event: DiagnosticEventInput) => void;
  /** Override WebSocket `bufferedAmount` backpressure threshold (bytes) */
  maxBufferedBytes?: number;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
};

/**
 * The connection to the daemon: probes `/browsermcp/status` on each port in turn (CORS, so a missing daemon doesn't fill the extension's error log), opens `/extension`, exchanges `hello` and `welcome` and answers the daemon's requests and pings.
 *
 * Keeps Chrome 116+ MV3 Service Workers alive via 20s bidirectional application-level `ping`/`pong` WebSocket frames (RFC 6455 control frames do NOT reset Chrome's 30s SW idle timer), enforces connect and silence timeouts, checks frame sizes against `RELAY_MAX_MESSAGE_BYTES` to avoid WS 1009 loops, and resets backoff only after a connection stays healthy for 5s.
 *
 * It also answers a 0.1.x server on `LEGACY_PORT`, found with a `no-cors` probe, with `LEGACY_SERVER_MESSAGE` to every command, alongside a 2.0 daemon.
 */
export class RelayConnection {
  readonly #options: RelayConnectionOptions;
  readonly #fetch: typeof fetch;
  readonly #WebSocket: typeof WebSocket;

  #socket: WebSocket | null = null;
  #welcomed = false;
  /** Resolves once `welcome` was handled, so requests wait for pairing */
  #ready: Promise<void> = Promise.resolve();
  #untrusted = false;
  /** Resolves the pending pairing exchange with the daemon's revealed nonce, or null when the connection closed or the daemon took too long */
  #revealWaiter: ((nonce: unknown) => void) | null = null;
  #cycling = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #connectTimer: ReturnType<typeof setTimeout> | undefined;
  #welcomeTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #silenceTimer: ReturnType<typeof setTimeout> | undefined;
  #stableTimer: ReturnType<typeof setTimeout> | undefined;
  #attempt = 0;
  #lastSeenAt = 0;
  #connectedAt: number | null = null;
  #pingSeq = 0;
  #hasEverWelcomed = false;
  #lastCloseCode: number | null = null;
  #pendingCloseReason: string | null = null;
  #stopped = false;
  readonly #inflightRequests = new Map<number, AbortController>();
  readonly #maxBufferedBytes: number;
  #droppedBackpressureEvents = 0;
  #lastBackpressureDiagAt = 0;

  #legacySocket: WebSocket | null = null;
  #legacyProbing = false;
  #legacyWebSocketRetryAt = 0;

  constructor(options: RelayConnectionOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
    this.#WebSocket = options.WebSocket ?? WebSocket;
    this.#maxBufferedBytes =
      options.maxBufferedBytes ?? DEFAULT_WS_BACKPRESSURE_BYTES;
  }

  /** Connected, and the daemon proved its key */
  get isWelcomed(): boolean {
    return this.#welcomed;
  }

  /** Timestamp when the active connection completed `welcome`, or null when disconnected */
  get connectedAt(): number | null {
    return this.#connectedAt;
  }

  /** True when a WebSocket is open/connecting or ports are actively being probed */
  get isConnectedOrConnecting(): boolean {
    return this.#socket !== null || this.#cycling;
  }

  /** Starts looking for the daemon unless connected, connecting or waiting to retry */
  ensureRunning(): void {
    if (
      !this.#socket &&
      !this.#cycling &&
      this.#timer === undefined &&
      !this.#stopped
    ) {
      void this.#cycle();
    }
  }

  /** Event-driven wake reconnect: immediately looks for the daemon if disconnected and not explicitly refused (`anotherBrowser` / `untrusted`) */
  ensureConnected(): void {
    if (
      this.#stopped ||
      this.#socket ||
      this.#cycling ||
      this.#untrusted ||
      this.#lastCloseCode === RelayCloseCode.anotherBrowser
    ) {
      return;
    }
    this.#diag("ws_wake_reconnect", "info", "event-driven reconnect");
    this.connectNow();
  }

  /** Looks for the daemon now instead of waiting for the next retry (e.g. when the popup opens) */
  connectNow(): void {
    if (this.#socket || this.#cycling || this.#stopped) {
      return;
    }
    clearTimeout(this.#timer);
    this.#timer = undefined;
    void this.#cycle();
  }

  /** Drops the connection and looks for the daemon again now (the ports to try changed) */
  reconnect(): void {
    this.#attempt = 0;
    if (this.#socket) {
      this.#pendingCloseReason = "manual-reconnect";
      // `#handleClose()` schedules the next look
      this.#socket.close();
      return;
    }
    this.connectNow();
  }

  /** Every 30 s: restarts the loop if it stopped, and closes a connection that went silent (legacy 9009 is probed only on startup/reconnect cycles, not while healthy) */
  watchdog(): void {
    if (
      this.#socket &&
      this.#welcomed &&
      Date.now() - this.#lastSeenAt > RELAY_APP_SILENCE_TIMEOUT_MS
    ) {
      this.#closeForSilence(this.#socket);
    }
    this.ensureRunning();
  }

  /** Stops looking and closes the connections (when the listeners are removed, e.g. in tests) */
  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#clearSocketTimers();
    this.#pendingCloseReason = "stopped";
    this.#socket?.close();
    this.#legacySocket?.close();
  }

  /** Sends an event, if connected (shedding high-noise CDP events when WebSocket send buffer backs up) */
  sendEvent(event: ExtensionEvent): void {
    if (!this.#welcomed) {
      return;
    }
    const ws = this.#socket;
    if (
      ws &&
      event.type === "cdpEvent" &&
      DROPPABLE_HIGH_NOISE_CDP_EVENTS.has(event.data.method) &&
      typeof ws.bufferedAmount === "number" &&
      ws.bufferedAmount >= this.#maxBufferedBytes
    ) {
      this.#droppedBackpressureEvents += 1;
      const now = Date.now();
      if (now - this.#lastBackpressureDiagAt >= BACKPRESSURE_DIAG_INTERVAL_MS) {
        this.#lastBackpressureDiagAt = now;
        this.#diag(
          "ws_backpressure_drop",
          "warn",
          `shed ${this.#droppedBackpressureEvents} high-noise CDP events while bufferedAmount=${ws.bufferedAmount}`,
          {
            droppedTotal: this.#droppedBackpressureEvents,
            bufferedAmount: ws.bufferedAmount,
            method: event.data.method,
          },
        );
      }
      return;
    }
    this.#send(ws, { type: "event", event });
  }

  /** Requests the daemon to set (`instanceId`) or clear (`null`) the global unique default browser instance */
  sendSetDefaultInstance(instanceId: string | null): boolean {
    if (!this.#welcomed || this.#socket?.readyState !== this.#WebSocket.OPEN) {
      return false;
    }
    this.#send(this.#socket, {
      type: "set_default_instance",
      instanceId,
    });
    return true;
  }

  async #cycle(): Promise<void> {
    if (this.#socket || this.#cycling || this.#stopped) {
      return;
    }
    this.#cycling = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    try {
      void this.#probeLegacy();
      let outcome: ConnectionStatus = { state: "searching" };
      const ports = await this.#options.getPorts();
      if (this.#stopped) {
        return;
      }
      // Probe all configured relay ports concurrently while preserving priority order (prevents a hung first port from stalling reconnect by 2-6s)
      const statuses = await Promise.all(
        ports.map((port) => this.#probe(port)),
      );
      if (this.#stopped) {
        return;
      }
      for (let i = 0; i < ports.length; i++) {
        const port = ports[i]!;
        const status = statuses[i];
        if (!status) {
          continue;
        }
        if (RELAY_PROTOCOL_VERSION > status.protocol) {
          outcome = { state: "updateServer", daemonVersion: status.version };
        } else if (RELAY_PROTOCOL_VERSION < status.minProtocol) {
          outcome = { state: "updateExtension", daemonVersion: status.version };
        } else {
          this.#open(port);
          return;
        }
        break;
      }
      await this.#options.setStatus(outcome);
      this.#scheduleRetry();
    } catch (error) {
      console.error("Couldn't look for the Browser MCP server", error);
      this.#diag(
        "ws_probe_error",
        "error",
        error instanceof Error ? error.message : String(error),
      );
      this.#scheduleRetry();
    } finally {
      this.#cycling = false;
    }
  }

  #scheduleRetry(): void {
    if (this.#timer !== undefined || this.#stopped) {
      return;
    }
    const delays = EXT_RECONNECT_DELAYS_MS;
    const delay = delays[Math.min(this.#attempt, delays.length - 1)];
    this.#attempt++;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#cycle();
    }, delay);
  }

  async #probe(port: number): Promise<RelayStatus | null> {
    try {
      const response = await this.#fetchWithTimeout(
        `http://127.0.0.1:${port}${RelayPaths.status}`,
      );
      if (!response.ok) {
        return null;
      }
      const status = (await response.json()) as Partial<RelayStatus>;
      return status.product === RELAY_PRODUCT &&
        typeof status.protocol === "number" &&
        typeof status.minProtocol === "number"
        ? (status as RelayStatus)
        : null;
    } catch {
      return null;
    }
  }

  #open(port: number): void {
    if (this.#hasEverWelcomed) {
      this.#options.onReconnect?.();
      this.#diag("ws_reconnect", "info", `reconnecting on port ${port}`, {
        port,
        attempt: this.#attempt,
      });
    } else {
      this.#diag("ws_connecting", "info", `connecting on port ${port}`, {
        port,
      });
    }
    const challenge = createChallenge();
    const ws = new this.#WebSocket(
      `ws://127.0.0.1:${port}${RelayPaths.extension}`,
    );
    this.#clearSocketTimers();
    this.#socket = ws;
    this.#welcomed = false;
    this.#untrusted = false;
    this.#connectedAt = null;
    this.#lastCloseCode = null;
    this.#pendingCloseReason = null;
    this.#ready = Promise.resolve();
    this.#lastSeenAt = Date.now();

    // Prevent hanging indefinitely in CONNECTING state
    this.#connectTimer = setTimeout(() => {
      if (this.#socket !== ws || ws.readyState === this.#WebSocket.OPEN) {
        return;
      }
      this.#pendingCloseReason = "connect-timeout";
      this.#diag(
        "ws_connect_timeout",
        "warn",
        `connect timed out after ${RELAY_CONNECT_TIMEOUT_MS}ms`,
        { port },
      );
      ws.close();
    }, RELAY_CONNECT_TIMEOUT_MS);

    ws.addEventListener("open", () => {
      if (this.#socket !== ws) {
        return;
      }
      clearTimeout(this.#connectTimer);
      this.#connectTimer = undefined;
      this.#lastSeenAt = Date.now();
      this.#diag("ws_open", "info", `opened on port ${port}`, { port });
      this.#welcomeTimer = setTimeout(() => {
        if (this.#socket !== ws || this.#welcomed) {
          return;
        }
        this.#pendingCloseReason = "welcome-timeout";
        this.#diag(
          "ws_welcome_timeout",
          "warn",
          `welcome timed out after ${RELAY_CONNECT_TIMEOUT_MS}ms`,
          { port },
        );
        ws.close();
      }, RELAY_CONNECT_TIMEOUT_MS);
      void this.#options.createHello(challenge).then(
        (hello) => this.#send(ws, hello),
        (error: unknown) => {
          this.#diag(
            "ws_hello_error",
            "error",
            error instanceof Error ? error.message : String(error),
          );
          ws.close();
        },
      );
    });

    ws.addEventListener("message", (event: MessageEvent) => {
      if (this.#socket !== ws) {
        return;
      }
      const message = parse<DaemonMessage>(event.data);
      if (!message) {
        return;
      }
      this.#lastSeenAt = Date.now();
      if (this.#welcomed) {
        this.#armSilenceTimer(ws);
      }
      if (message.type === "ping") {
        this.#send(ws, {
          type: "pong",
          ...(message.id !== undefined && { id: message.id }),
          ...(message.ts !== undefined && { ts: message.ts }),
        });
      } else if (message.type === "welcome") {
        clearTimeout(this.#welcomeTimer);
        this.#welcomeTimer = undefined;
        // Never rejects, so requests still get answers (errors) when handling `welcome` failed
        this.#ready = this.#handleWelcome(ws, port, message, challenge).catch(
          (error: unknown) => {
            console.error(
              "Couldn't handle the Browser MCP server's welcome",
              error,
            );
            this.#diag(
              "ws_welcome_error",
              "error",
              error instanceof Error ? error.message : String(error),
            );
          },
        );
      } else if (message.type === "pairingReveal") {
        this.#revealWaiter?.(message.nonce);
      } else if (isDefaultInstanceSyncMessage(message)) {
        const synced = extractDefaultInstanceState(message);
        void this.#ready.then(() => {
          if (this.#socket === ws && this.#welcomed) {
            this.#options.onDefaultInstance?.(synced);
          }
        });
      } else if (message.type === "request") {
        void this.#ready.then(() => this.#handleRequest(ws, message));
      } else if (isRelayCancelMessage(message)) {
        const controller = this.#inflightRequests.get(message.id);
        if (controller && !controller.signal.aborted) {
          controller.abort(
            createStructuredError(message.reason ?? "Request cancelled", {
              errorCode: "CANCELLED",
              retryable: false,
            }),
          );
          this.#diag(
            "ws_request_cancelled",
            "info",
            message.reason ?? `cancelled request #${message.id}`,
            { id: message.id },
          );
        }
      }
    });

    ws.addEventListener("error", () => {
      if (this.#socket !== ws) {
        return;
      }
      this.#diag("ws_error", "warn", `WebSocket error on port ${port}`, {
        port,
      });
    });

    ws.addEventListener("close", (event: CloseEvent) => {
      void this.#handleClose(ws, event.code, event.reason);
    });
  }

  async #handleWelcome(
    ws: WebSocket,
    port: number,
    welcome: Welcome,
    challenge: string,
  ): Promise<void> {
    if (!(await this.#options.verifyWelcome(welcome, challenge, port))) {
      await this.#distrust(ws, "The signature didn't verify");
      return;
    }
    if (this.#socket !== ws) {
      return;
    }
    let code: string | null = null;
    if (!(await this.#options.isPaired(welcome.publicKey))) {
      const outcome = await this.#exchangePairingNonces(ws, welcome);
      if (outcome === "mismatch") {
        await this.#distrust(ws, "The reveal didn't match the commitment");
        return;
      }
      if (outcome === null) {
        return;
      }
      code = outcome;
    }
    if (this.#socket !== ws) {
      return;
    }
    this.#welcomed = true;
    this.#hasEverWelcomed = true;
    this.#connectedAt = Date.now();
    this.#lastSeenAt = this.#connectedAt;
    this.#startHeartbeat(ws);
    this.#armSilenceTimer(ws);
    this.#stableTimer = setTimeout(() => {
      if (this.#socket === ws && this.#welcomed) {
        this.#attempt = 0;
      }
    }, STABLE_CONNECTION_MS);
    this.#diag(
      "ws_welcome",
      "info",
      `connected to daemon v${welcome.daemonVersion}`,
      {
        port,
        daemonVersion: welcome.daemonVersion,
        paired: code === null,
      },
    );
    await this.#options.onWelcome(welcome, port, code);
  }

  #startHeartbeat(ws: WebSocket): void {
    clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = setInterval(() => {
      if (this.#socket !== ws || !this.#welcomed) {
        clearInterval(this.#heartbeatTimer);
        this.#heartbeatTimer = undefined;
        return;
      }
      if (Date.now() - this.#lastSeenAt > RELAY_APP_SILENCE_TIMEOUT_MS) {
        this.#closeForSilence(ws);
        return;
      }
      const id = ++this.#pingSeq;
      const ts = Date.now();
      this.#send(ws, { type: "ping", id, ts });
    }, RELAY_APP_HEARTBEAT_INTERVAL_MS);
  }

  #armSilenceTimer(ws: WebSocket): void {
    clearTimeout(this.#silenceTimer);
    this.#silenceTimer = setTimeout(() => {
      if (this.#socket !== ws || !this.#welcomed) {
        return;
      }
      if (Date.now() - this.#lastSeenAt >= RELAY_APP_SILENCE_TIMEOUT_MS) {
        this.#closeForSilence(ws);
      } else {
        this.#armSilenceTimer(ws);
      }
    }, RELAY_APP_SILENCE_TIMEOUT_MS + 1);
  }

  #closeForSilence(ws: WebSocket): void {
    if (this.#socket !== ws) {
      return;
    }
    // Immediately detach `#socket` so a half-open socket stuck in CLOSING can never block reconnection
    this.#clearSocketTimers();
    this.#socket = null;
    this.#revealWaiter?.(null);
    this.#abortAllInflight("Connection closed due to silence timeout");
    this.#welcomed = false;
    this.#connectedAt = null;
    this.#lastCloseCode = 1006;
    this.#pendingCloseReason = null;
    this.#diag(
      "ws_silence_timeout",
      "warn",
      `no inbound messages for >${RELAY_APP_SILENCE_TIMEOUT_MS}ms; closing socket`,
    );
    this.#diag("ws_disconnect", "warn", "silence-timeout", {
      code: 1006,
      reason: "silence-timeout",
    });
    this.#options.onDisconnect("silence-timeout");
    void this.#options.setStatus({ state: "searching" });
    this.#scheduleRetry();
    try {
      ws.close();
    } catch {
      // Already closing or closed
    }
  }

  #clearSocketTimers(): void {
    clearTimeout(this.#connectTimer);
    this.#connectTimer = undefined;
    clearTimeout(this.#welcomeTimer);
    this.#welcomeTimer = undefined;
    clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
    clearTimeout(this.#silenceTimer);
    this.#silenceTimer = undefined;
    clearTimeout(this.#stableTimer);
    this.#stableTimer = undefined;
  }

  /**
   * For a key the user didn't allow yet: sends `pairingNonce` and waits for the daemon's `pairingReveal`, then checks it against `welcome`'s `pairingCommitment` and computes the six-digit code (see "Pairing" in `@browsermcp/protocol`). The extension's nonce is fresh for each connection and sent only after the daemon committed to its own. `mismatch`: the reveal doesn't match; null: the connection closed, or the daemon didn't answer in time (the connection is closed and retried)
   */
  async #exchangePairingNonces(
    ws: WebSocket,
    welcome: Welcome,
  ): Promise<string | "mismatch" | null> {
    const extensionNonce = createPairingNonce();
    const daemonNonce = await new Promise<unknown>((resolve) => {
      const timer = setTimeout(() => {
        this.#revealWaiter = null;
        this.#pendingCloseReason = "pairing-timeout";
        resolve(null);
        ws.close();
      }, RELAY_CONNECT_TIMEOUT_MS);
      this.#revealWaiter = (nonce) => {
        clearTimeout(timer);
        this.#revealWaiter = null;
        resolve(nonce);
      };
      this.#send(ws, { type: "pairingNonce", nonce: extensionNonce });
    });
    if (daemonNonce === null || this.#socket !== ws) {
      return null;
    }
    return (
      (await getPairingCode({
        publicKey: welcome.publicKey,
        pairingCommitment: welcome.pairingCommitment,
        extensionNonce,
        daemonNonce,
      })) ?? "mismatch"
    );
  }

  /** The daemon couldn't prove its key, or its pairing code: it isn't offered **Allow** */
  async #distrust(ws: WebSocket, reason: string): Promise<void> {
    this.#untrusted = true;
    this.#pendingCloseReason = `untrusted: ${reason}`;
    this.#diag("ws_untrusted", "warn", reason);
    await this.#options.setStatus({ state: "untrusted" });
    ws.close(UNTRUSTED_CLOSE_CODE, reason);
  }

  #abortAllInflight(reason: string): void {
    if (this.#inflightRequests.size === 0) {
      return;
    }
    const err = createStructuredError(reason, {
      errorCode: "CANCELLED",
      retryable: true,
    });
    for (const controller of this.#inflightRequests.values()) {
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
    }
    this.#inflightRequests.clear();
  }

  async #handleRequest(
    ws: WebSocket,
    message: Extract<DaemonMessage, { type: "request" }>,
  ): Promise<void> {
    const { id, type: _type, ...request } = message;
    const controller = new AbortController();
    this.#inflightRequests.set(id, controller);
    try {
      if (!this.#welcomed) {
        throw createStructuredError(
          "The extension hasn't accepted this connection",
          { errorCode: "NOT_PAIRED", retryable: false },
        );
      }
      const result = await this.#options.onRequest(
        request as ExtensionRequest,
        controller.signal,
      );
      this.#send(ws, { type: "response", id, result });
    } catch (error) {
      const structured = extractStructuredError(error);
      this.#send(ws, {
        type: "response",
        id,
        error: error instanceof Error ? error.message : String(error),
        ...(structured && {
          errorCode: structured.errorCode,
          ...(structured.retryable !== undefined && {
            retryable: structured.retryable,
          }),
          ...(structured.retryAfterMs !== undefined && {
            retryAfterMs: structured.retryAfterMs,
          }),
          ...(structured.details !== undefined && {
            details: structured.details,
          }),
        }),
      });
    } finally {
      if (this.#inflightRequests.get(id) === controller) {
        this.#inflightRequests.delete(id);
      }
    }
  }

  async #handleClose(ws: WebSocket, code: number, reason: string) {
    if (this.#socket !== ws) {
      return;
    }
    this.#clearSocketTimers();
    this.#socket = null;
    this.#revealWaiter?.(null);
    this.#abortAllInflight("Connection closed");
    this.#welcomed = false;
    this.#connectedAt = null;
    this.#lastCloseCode = code;

    const disconnectReason =
      this.#pendingCloseReason ??
      (reason ? `code=${code} (${reason})` : `code=${code}`);
    this.#pendingCloseReason = null;

    this.#diag("ws_disconnect", "warn", disconnectReason, { code, reason });
    this.#options.onDisconnect(disconnectReason);

    let status: ConnectionStatus | null = { state: "searching" };
    if (code === RelayCloseCode.unsupportedProtocol) {
      status =
        reason === RelayUpdateReason.updateExtension
          ? { state: "updateExtension" }
          : { state: "updateServer" };
    } else if (code === RelayCloseCode.anotherBrowser) {
      status = { state: "anotherBrowser" };
    } else if (this.#untrusted) {
      status = null;
    } else if (code === RelayCloseCode.shuttingDown) {
      this.#attempt = 0;
    }
    if (status) {
      await this.#options.setStatus(status);
    }
    // Too many browsers are connected, or (daemons before 2.4) the daemon chose another browser: retrying at once would be refused again, or take it back so two idle browsers flip-flop. The watchdog (30 s) or the popup opening (`connectNow()`) tries again
    if (code !== RelayCloseCode.anotherBrowser) {
      this.#scheduleRetry();
    }
  }

  #send(ws: WebSocket | null, message: ExtensionMessage): void {
    if (ws?.readyState !== this.#WebSocket.OPEN) {
      return;
    }
    const serialized = JSON.stringify(message);
    // Fast-path: UTF-8 uses at most 3 bytes per UTF-16 code unit (<= 32 MiB) and at least 1 byte per code unit.
    const withinLimit =
      serialized.length * 3 <= RELAY_MAX_MESSAGE_BYTES
        ? true
        : serialized.length > RELAY_MAX_MESSAGE_BYTES
          ? false
          : utf8ByteLength(serialized, RELAY_MAX_MESSAGE_BYTES) <=
            RELAY_MAX_MESSAGE_BYTES;
    if (!withinLimit) {
      const byteLength = utf8ByteLength(serialized);
      this.#diag(
        "ws_frame_oversized",
        "error",
        `dropped ${message.type} frame (${byteLength} bytes > ${RELAY_MAX_MESSAGE_BYTES} bytes)`,
        { messageType: message.type, byteLength },
      );
      if (message.type === "response") {
        try {
          ws.send(
            JSON.stringify({
              type: "response",
              id: message.id,
              error: `Response exceeded the ${RELAY_MAX_MESSAGE_BYTES} byte relay frame limit (${byteLength} bytes). Narrow the CSS selector, use \`get text\` / \`get markdown\`, or read in chunks with \`--offset\` / \`--max\``,
            } satisfies ExtensionMessage),
          );
        } catch (error) {
          this.#handleSendFailure(ws, error);
        }
      } else {
        console.warn(
          `Dropped oversized relay ${message.type} frame (${byteLength} bytes)`,
        );
      }
      return;
    }
    try {
      ws.send(serialized);
    } catch (error) {
      this.#handleSendFailure(ws, error);
    }
  }

  #handleSendFailure(ws: WebSocket, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.#diag("ws_send_error", "error", detail);
    if (this.#socket === ws) {
      this.#pendingCloseReason = `send-error: ${detail}`;
      try {
        ws.close();
      } catch {
        // Already closed
      }
    }
  }

  #diag(
    type: string,
    level: "info" | "warn" | "error",
    detail?: string,
    data?: Record<string, unknown>,
  ): void {
    this.#options.onDiagnostic?.({ type, level, detail, data });
  }

  /**
   * Looks for a 0.1.x server on `LEGACY_PORT` with a `no-cors` request, which resolves whenever anything answers HTTP there (0.1.x has no CORS), and connects to it with its WebSocket protocol, answering every command with `LEGACY_SERVER_MESSAGE`. 0.1.x passes the error on to the model as the tool's result
   */
  async #probeLegacy(): Promise<void> {
    if (this.#legacySocket || this.#legacyProbing || this.#stopped) {
      return;
    }
    this.#legacyProbing = true;
    try {
      const port = (await this.#options.getLegacyPort?.()) ?? LEGACY_PORT;
      const answers = await this.#fetchWithTimeout(
        `http://localhost:${port}/`,
        { mode: "no-cors" },
      ).then(
        () => true,
        () => false,
      );
      if (!answers) {
        await this.#options.setLegacyServer(false);
        return;
      }
      if (Date.now() < this.#legacyWebSocketRetryAt) {
        return;
      }
      this.#openLegacy(port);
    } finally {
      this.#legacyProbing = false;
    }
  }

  #openLegacy(port: number): void {
    const ws = new this.#WebSocket(`ws://localhost:${port}`);
    this.#legacySocket = ws;
    let opened = false;
    ws.addEventListener("open", () => {
      opened = true;
      void this.#options.setLegacyServer(true);
    });
    ws.addEventListener("message", (event: MessageEvent) => {
      // 0.1.x's messages: `{ id, type, payload }`, answered with `{ id, type: "messageResponse", payload: { requestId, result?, error? } }`
      const message = parse<{ id?: string; type?: string }>(event.data);
      if (!message?.id || message.type === "messageResponse") {
        return;
      }
      if (ws.readyState === this.#WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            id: crypto.randomUUID(),
            type: "messageResponse",
            payload: { requestId: message.id, error: LEGACY_SERVER_MESSAGE },
          }),
        );
      }
    });
    ws.addEventListener("close", () => {
      if (this.#legacySocket === ws) {
        this.#legacySocket = null;
      }
      if (!opened) {
        // Something else answers HTTP on the port
        this.#legacyWebSocketRetryAt = Date.now() + LEGACY_WEBSOCKET_RETRY_MS;
      }
      // Otherwise the flag stays until a probe finds the port free: a 0.1.x server that closed the connection for another browser's is still there
    });
  }

  #fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    return this.#fetch(url, { ...init, signal: controller.signal }).finally(
      () => clearTimeout(timer),
    );
  }
}

function utf8ByteLength(text: string, limit?: number): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (limit !== undefined && bytes > limit) {
      return bytes;
    }
  }
  return bytes;
}

function extractDefaultInstanceState(
  message: DefaultInstanceState,
): DefaultInstanceState {
  return {
    defaultInstanceId: message.defaultInstanceId,
    ...(message.defaultBrowserName !== undefined && {
      defaultBrowserName: message.defaultBrowserName,
    }),
    ...(message.defaultOnline !== undefined && {
      defaultOnline: message.defaultOnline,
    }),
    ...(message.updatedAt !== undefined && { updatedAt: message.updatedAt }),
    ...(message.connectedInstances !== undefined && {
      connectedInstances: message.connectedInstances.map((item) => ({
        ...item,
      })),
    }),
  };
}

function parse<T>(data: unknown): T | null {
  if (typeof data !== "string") {
    return null;
  }
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === "object" && value !== null ? (value as T) : null;
  } catch {
    return null;
  }
}
