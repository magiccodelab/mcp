import { createHash } from "node:crypto";
import type { RawData, WebSocket } from "ws";

import {
  DEFAULT_INSTANCE_CAPABILITY,
  type DaemonMessage,
  type DefaultInstanceState,
  type ExtensionEvent,
  type ExtensionMessage,
  type ExtensionRequestMap,
  type ExtensionRequestMethod,
  type ExtensionState,
  RELAY_APP_HEARTBEAT_INTERVAL_MS,
  RELAY_APP_SILENCE_TIMEOUT_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PING_TIMEOUT_MS,
  RELAY_PROTOCOL_VERSION,
  type RelayCapability,
  RelayCloseCode,
  RelayUpdateReason,
  type WelcomeMessage,
  createPairingNonce,
  isWithinRelayMessageLimit,
  pairingCode,
  pairingPayload,
} from "@browsermcp/protocol";

import { RELAY_MIN_PROTOCOL_VERSION } from "@/relay/constants";
import type { Logger } from "@/utils/log";

export type ExtensionHello = Extract<ExtensionMessage, { type: "hello" }>;

/** What the daemon announces in `welcome` */
const DAEMON_CAPABILITIES: RelayCapability[] = [DEFAULT_INSTANCE_CAPABILITY];

/** Rejected by `ExtensionConnection.accept()` when the extension's protocol is too old; the socket was closed with `RelayCloseCode.unsupportedProtocol` */
export class ExtensionProtocolError extends Error {
  constructor(readonly extensionProtocol: number) {
    super(`Extension protocol ${extensionProtocol} is no longer supported`);
  }
}

/** The daemon's pairing key (`~/.browsermcp/identity.json`) */
export type PairingKey = {
  /** Base64 SPKI */
  publicKey: string;
  /** Signs the UTF-8 bytes of `payload`, returning base64 IEEE P1363 */
  sign(payload: string): string;
};

export type ExtensionConnectionOptions = {
  daemonVersion: string;
  identity: PairingKey;
  /** The port the extension dialed, signed with its challenge (`pairingPayload()`) */
  port: number;
  log: Logger;
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  pingTimeoutMs?: number;
  /** Close the socket if no application-level frame arrives within this window (`RELAY_APP_SILENCE_TIMEOUT_MS`) */
  silenceTimeoutMs?: number;
  /** How long a request waits for the extension's answer: `REQUEST_TIMEOUT_MS`, or tiered CDP timeouts for `cdp` */
  requestTimeoutMs?: number;
  /** Backpressure ceiling on `ws.bufferedAmount` before non-teardown outbound requests fail fast */
  maxBufferedBytes?: number;
  /** Initial global default instance state attached to `welcome` during handshake */
  defaultInstance?: () => DefaultInstanceState;
};

/** How long a non-CDP request to the extension waits for its answer */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Default timeout for ordinary CDP commands (reduced from 5 min to prevent stalled tabs hanging IPC) */
export const CDP_REQUEST_TIMEOUT_MS = 45_000;
/** Extended timeout for intentionally long-running CDP commands (e.g. `Runtime.evaluate`, `Page.captureScreenshot`, `Page.printToPDF`, `Page.navigate`) */
export const CDP_LONG_REQUEST_TIMEOUT_MS = 90_000;
/** Short timeout for teardown/disable/unfreeze CDP commands so hung tabs never stall detach or cleanup */
export const CDP_TEARDOWN_TIMEOUT_MS = 2_000;
/** Outbound WebSocket `bufferedAmount` ceiling (8 MiB) before non-critical requests fail fast */
export const EXTENSION_WS_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

const LONG_CDP_METHODS = new Set([
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.awaitPromise",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Page.navigate",
  "Page.reload",
]);

const TEARDOWN_EXTENSION_METHODS = new Set<ExtensionRequestMethod>([
  "detach",
  "releaseTabDebugger",
  "closeTab",
]);

/** Computes a method-tiered timeout for a CDP request so teardown commands fail fast and ordinary commands don't hang for 5 minutes */
export function cdpTimeoutForMethod(
  method?: string,
  params?: Record<string, unknown>,
): number {
  if (!method) {
    return CDP_REQUEST_TIMEOUT_MS;
  }
  if (
    method === "Page.stopScreencast" ||
    method === "Runtime.runIfWaitingForDebugger" ||
    method === "Target.detachFromTarget" ||
    method.endsWith(".disable") ||
    (method === "Emulation.setFocusEmulationEnabled" &&
      params?.enabled === false) ||
    (method === "Target.setAutoAttach" && params?.autoAttach === false) ||
    (method === "Input.setIgnoreInputEvents" && params?.ignore === false)
  ) {
    return CDP_TEARDOWN_TIMEOUT_MS;
  }
  if (LONG_CDP_METHODS.has(method)) {
    return CDP_LONG_REQUEST_TIMEOUT_MS;
  }
  return CDP_REQUEST_TIMEOUT_MS;
}

type Callback = (error: Error | null, result?: unknown) => void;

/**
 * One extension's WebSocket on `/extension`, after `hello` / `welcome`: requests to the extension, its events and state, and a ping every 20 s that closes a connection whose service worker stopped answering
 */
export class ExtensionConnection {
  state: ExtensionState;
  private nextId = 1;
  private pending = new Map<number, Callback>();
  private pongs = new Map<number, (alive: boolean) => void>();
  private eventListeners = new Set<(event: ExtensionEvent) => void>();
  private setDefaultListeners = new Set<(instanceId: string | null) => void>();
  private closeListeners = new Set<(code: number, reason: string) => void>();
  private pingTimer: NodeJS.Timeout | undefined;
  private silenceTimer: NodeJS.Timeout | undefined;
  private lastActivityAt = Date.now();
  private lastBackpressureLogAt = 0;
  private closed = false;
  private pairingNonceReceived = false;
  /** The six-digit code the popup shows next to **Allow** (`pairingCode()`), once the extension sent its nonce (`pairingNonce`, only for a key it hasn't paired with) */
  pairingCode: string | null = null;

  private constructor(
    private readonly ws: WebSocket,
    readonly hello: ExtensionHello,
    private readonly options: ExtensionConnectionOptions,
    /** The nonce behind `welcome`'s `pairingCommitment`, revealed once the extension sent its own */
    private readonly daemonNonce: string,
  ) {
    this.state = hello.state;
    this.lastActivityAt = Date.now();
    ws.on("message", (data) => this.onMessage(data));
    ws.on("close", (code, reason) => this.handleClose(code, reason.toString()));
    ws.on("error", (error) => options.log("Extension socket error:", error));
    this.resetSilenceTimer();
    const heartbeatIntervalMs =
      options.pingIntervalMs ?? RELAY_APP_HEARTBEAT_INTERVAL_MS;
    const silenceTimeoutMs =
      options.silenceTimeoutMs ?? RELAY_APP_SILENCE_TIMEOUT_MS;
    if (heartbeatIntervalMs > 0) {
      this.pingTimer = setInterval(() => {
        if (this.closed) {
          return;
        }
        // Application-level JSON ping resets Chrome 116+ MV3 Service Worker 30s idle timer via DOMWebSocket activity
        void this.ping(options.pingTimeoutMs ?? RELAY_PING_TIMEOUT_MS).then(
          (alive) => {
            if (
              !alive &&
              !this.closed &&
              Date.now() - this.lastActivityAt >= silenceTimeoutMs
            ) {
              options.log("The extension stopped answering pings; closing");
              this.terminateDeadConnection("The extension stopped answering");
            }
          },
        );
      }, heartbeatIntervalMs);
      this.pingTimer.unref?.();
    }
  }

  /**
   * Waits for `hello`, checks the protocol and answers `welcome` with the daemon's key, its commitment to a fresh nonce for the pairing code and its signature of both with the challenge (see "Pairing" in `@browsermcp/protocol`). A too-old extension is closed with 4001 and `update-extension`
   */
  static accept(
    ws: WebSocket,
    options: ExtensionConnectionOptions,
  ): Promise<ExtensionConnection> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        ws.close(1008, "Expected hello");
        reject(new Error("The extension didn't send hello"));
      }, options.helloTimeoutMs ?? RELAY_CONNECT_TIMEOUT_MS);
      ws.once("close", () => {
        clearTimeout(timeout);
        reject(new Error("The extension closed before hello"));
      });
      ws.once("message", (data) => {
        clearTimeout(timeout);
        let message: ExtensionMessage | undefined;
        try {
          message = JSON.parse(data.toString());
        } catch {
          message = undefined;
        }
        if (
          message?.type !== "hello" ||
          typeof message.challenge !== "string"
        ) {
          ws.close(1008, "Expected hello");
          reject(new Error("The extension didn't send hello"));
          return;
        }
        if (
          typeof message.protocol !== "number" ||
          message.protocol < RELAY_MIN_PROTOCOL_VERSION
        ) {
          ws.close(
            RelayCloseCode.unsupportedProtocol,
            RelayUpdateReason.updateExtension,
          );
          reject(new ExtensionProtocolError(message.protocol));
          return;
        }
        // Committed to before the extension sends its nonce, and revealed only after
        const daemonNonce = createPairingNonce();
        // `pairingCommitment()`, synchronously, so the connection listens before the extension's next frame
        const pairingCommitment = createHash("sha256")
          .update(Buffer.from(daemonNonce, "base64"))
          .digest("base64");
        const welcome: WelcomeMessage = {
          type: "welcome",
          protocol: RELAY_PROTOCOL_VERSION,
          daemonVersion: options.daemonVersion,
          capabilities: DAEMON_CAPABILITIES,
          publicKey: options.identity.publicKey,
          pairingCommitment,
          signature: options.identity.sign(
            pairingPayload(message.challenge, options.port, pairingCommitment),
          ),
          ...(options.defaultInstance
            ? { defaultInstance: options.defaultInstance() }
            : {}),
        };
        ws.send(JSON.stringify(welcome));
        resolve(new ExtensionConnection(ws, message, options, daemonNonce));
      });
    });
  }

  get open(): boolean {
    return !this.closed;
  }

  /**
   * Sends a request, calling back synchronously when the response frame arrives, so a CDP response is relayed before the events the extension sent after it (`request()` would defer it by a microtask). Calls back with an error if the extension doesn't answer within `timeoutMs`
   */
  send<M extends ExtensionRequestMethod>(
    method: M,
    params: ExtensionRequestMap[M]["params"],
    callback: (
      error: Error | null,
      result?: ExtensionRequestMap[M]["result"],
    ) => void,
    timeoutMs?: number,
  ) {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) {
      callback(new Error("The browser disconnected"));
      return;
    }
    const maxBufferedBytes =
      this.options.maxBufferedBytes ?? EXTENSION_WS_MAX_BUFFERED_BYTES;
    const isTeardown =
      TEARDOWN_EXTENSION_METHODS.has(method) ||
      (method === "cdp" &&
        cdpTimeoutForMethod(
          (params as { method?: string }).method,
          (params as { params?: Record<string, unknown> }).params,
        ) === CDP_TEARDOWN_TIMEOUT_MS);
    if (
      !isTeardown &&
      maxBufferedBytes > 0 &&
      (this.ws.bufferedAmount ?? 0) > maxBufferedBytes
    ) {
      const now = Date.now();
      if (now - this.lastBackpressureLogAt >= 10_000) {
        this.lastBackpressureLogAt = now;
        this.options.log(
          `Extension WebSocket backpressure (${this.ws.bufferedAmount} bytes buffered); rejecting ${method}`,
        );
      }
      callback(
        new Error(
          "Extension WebSocket send buffer is saturated; try again shortly",
        ),
      );
      return;
    }
    const effectiveTimeoutMs =
      timeoutMs ??
      this.options.requestTimeoutMs ??
      (method === "cdp"
        ? cdpTimeoutForMethod(
            (params as { method?: string }).method,
            (params as { params?: Record<string, unknown> }).params,
          )
        : REQUEST_TIMEOUT_MS);
    const id = this.nextId++;
    const message = { type: "request", id, method, params } as DaemonMessage;
    const serialized = JSON.stringify(message);
    const byteLength =
      serialized.length * 3 <= RELAY_MAX_MESSAGE_BYTES
        ? serialized.length
        : Buffer.byteLength(serialized, "utf8");
    if (!isWithinRelayMessageLimit(byteLength)) {
      callback(
        new Error(
          `Request payload (${byteLength} bytes) exceeds the ${RELAY_MAX_MESSAGE_BYTES} byte relay limit`,
        ),
      );
      return;
    }
    const timer = setTimeout(() => {
      if (this.pending.delete(id)) {
        callback(
          new Error(
            `The browser didn't answer ${method === "cdp" ? (params as { method: string }).method : method} in time`,
          ),
        );
      }
    }, effectiveTimeoutMs);
    timer.unref?.();
    this.pending.set(id, (error, result) => {
      clearTimeout(timer);
      (callback as Callback)(error, result);
    });
    try {
      this.ws.send(serialized);
    } catch {
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        pending(new Error("The browser disconnected"));
      }
    }
  }

  request<M extends ExtensionRequestMethod>(
    method: M,
    params: ExtensionRequestMap[M]["params"],
    timeoutMs?: number,
  ): Promise<ExtensionRequestMap[M]["result"]> {
    return new Promise((resolve, reject) => {
      this.send(
        method,
        params,
        (error, result) => {
          if (error) {
            reject(error);
          } else {
            resolve(result as ExtensionRequestMap[M]["result"]);
          }
        },
        timeoutMs,
      );
    });
  }

  /** Requests awaiting an answer */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Resolves whether the extension answered a ping within `timeoutMs` */
  ping(timeoutMs: number): Promise<boolean> {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) {
      return Promise.resolve(false);
    }
    const id = this.nextId++;
    const message: DaemonMessage = { type: "ping", id, ts: Date.now() };
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.pongs.delete(id);
        resolve(false);
      }, timeoutMs);
      this.pongs.set(id, (alive) => {
        clearTimeout(timeout);
        resolve(alive);
      });
    });
  }

  onEvent(listener: (event: ExtensionEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onSetDefaultInstance(
    listener: (instanceId: string | null) => void,
  ): () => void {
    this.setDefaultListeners.add(listener);
    return () => this.setDefaultListeners.delete(listener);
  }

  /** Pushes the latest global unique default instance state to this extension */
  sendDefaultInstance(state: DefaultInstanceState): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) {
      return;
    }
    const message: DaemonMessage = {
      type: "default_instance",
      ...state,
    };
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      // Socket closed mid-broadcast
    }
  }

  onClose(listener: (code: number, reason: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(code: number, reason: string) {
    if (this.ws.readyState === this.ws.OPEN) {
      this.ws.close(code, reason);
    }
    this.handleClose(code, reason);
  }

  private resetSilenceTimer() {
    clearTimeout(this.silenceTimer);
    if (this.closed) {
      return;
    }
    const silenceTimeoutMs =
      this.options.silenceTimeoutMs ?? RELAY_APP_SILENCE_TIMEOUT_MS;
    if (silenceTimeoutMs <= 0) {
      return;
    }
    this.silenceTimer = setTimeout(() => {
      if (!this.closed) {
        this.options.log(
          `No application frame from extension for ${silenceTimeoutMs}ms; closing dead connection`,
        );
        this.terminateDeadConnection("Silence timeout");
      }
    }, silenceTimeoutMs);
    this.silenceTimer.unref?.();
  }

  private terminateDeadConnection(reason: string) {
    try {
      this.ws.terminate();
    } catch {
      // Ignore socket errors during termination
    }
    this.handleClose(1006, reason);
  }

  private handleClose(code: number, reason: string) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.silenceTimer);
    const error = new Error(
      "The browser disconnected from Browser MCP while handling the command",
    );
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const callback of pending) {
      callback(error);
    }
    for (const pong of this.pongs.values()) {
      pong(false);
    }
    this.pongs.clear();
    for (const listener of this.closeListeners) {
      listener(code, reason);
    }
  }

  private onMessage(data: RawData) {
    // After `close()`, while the socket is still closing
    if (this.closed) {
      return;
    }
    let message: ExtensionMessage;
    try {
      message = JSON.parse(data.toString());
    } catch {
      this.options.log("The extension sent invalid JSON");
      return;
    }
    this.lastActivityAt = Date.now();
    this.resetSilenceTimer();
    switch (message.type) {
      case "response": {
        const callback = this.pending.get(message.id);
        if (!callback) {
          return;
        }
        this.pending.delete(message.id);
        if (message.error !== undefined) {
          callback(new Error(message.error));
        } else {
          callback(null, message.result);
        }
        return;
      }
      case "event": {
        if (message.event.type === "state") {
          this.state = message.event.data;
        }
        for (const listener of this.eventListeners) {
          try {
            listener(message.event);
          } catch (error) {
            this.options.log("Error handling an extension event:", error);
          }
        }
        return;
      }
      case "ping": {
        if (this.ws.readyState === this.ws.OPEN) {
          const pong: DaemonMessage = {
            type: "pong",
            ...(message.id !== undefined ? { id: message.id } : {}),
            ...(message.ts !== undefined ? { ts: message.ts } : {}),
          };
          try {
            this.ws.send(JSON.stringify(pong));
          } catch {
            // Socket closed mid-pong
          }
        }
        return;
      }
      case "pong": {
        if (message.id !== undefined) {
          this.pongs.get(message.id)?.(true);
          this.pongs.delete(message.id);
        } else {
          for (const resolve of this.pongs.values()) {
            resolve(true);
          }
          this.pongs.clear();
        }
        return;
      }
      case "set_default_instance": {
        if (
          message.instanceId === null ||
          typeof message.instanceId === "string"
        ) {
          for (const listener of this.setDefaultListeners) {
            try {
              listener(message.instanceId);
            } catch (error) {
              this.options.log(
                "Error handling set_default_instance from extension:",
                error,
              );
            }
          }
        }
        return;
      }
      case "pairingNonce": {
        this.onPairingNonce(message.nonce);
        return;
      }
    }
  }

  /** The extension's nonce for the pairing code: reveals the daemon's (once per connection) and computes the code the popup shows */
  private onPairingNonce(nonce: unknown) {
    if (this.pairingNonceReceived || typeof nonce !== "string" || !nonce) {
      this.options.log(
        "The extension sent an unexpected pairingNonce; closing",
      );
      this.close(1008, "Unexpected pairingNonce");
      return;
    }
    this.pairingNonceReceived = true;
    const reveal: DaemonMessage = {
      type: "pairingReveal",
      nonce: this.daemonNonce,
    };
    this.ws.send(JSON.stringify(reveal));
    void pairingCode(this.options.identity.publicKey, nonce, this.daemonNonce)
      .then((code) => {
        this.pairingCode = code;
      })
      .catch((error: unknown) => {
        this.options.log("Couldn't compute the pairing code:", error);
      });
  }
}
