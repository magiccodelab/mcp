import type { RawData, WebSocket } from "ws";

import type { RpcErrorPayload, RpcRequest, RpcResponse } from "@/contracts";

type MethodMap = Record<string, { params: unknown; result: unknown }>;

export type RpcRequestContext = {
  /** Aborted when the underlying WebSocket closes before the handler finishes */
  signal: AbortSignal;
};

export type RpcHandlers<In extends MethodMap> = {
  [M in keyof In]: (
    params: In[M]["params"],
    context?: RpcRequestContext,
  ) => Promise<In[M]["result"]>;
};

export type RpcPeerOptions = {
  /** Interval for WS keepalive pings (`0` disables). Default: `20_000` ms */
  heartbeatIntervalMs?: number;
  /** How long to wait for a pong/message before terminating a dead socket. Default: `10_000` ms */
  heartbeatTimeoutMs?: number;
  /** Optional error logger for underlying WebSocket errors */
  onError?: (error: Error) => void;
};

/** Structured error thrown by `RpcPeer.request()` when the remote side returned metadata */
export class RpcCallError extends Error {
  readonly code?: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly details?: Record<string, unknown>;

  constructor(payload: RpcErrorPayload) {
    super(payload.message);
    this.name = "RpcCallError";
    if (payload.code !== undefined) this.code = payload.code;
    if (payload.retryable !== undefined) this.retryable = payload.retryable;
    if (payload.retryAfterMs !== undefined)
      this.retryAfterMs = payload.retryAfterMs;
    if (payload.details !== undefined) this.details = payload.details;
  }
}

/** How long a request waits for its response by default */
export const RPC_TIMEOUT_MS = 30_000;
/** How long the daemon lets one `tools/call` run before answering with an error. The thin process waits a little longer, so the daemon's answer arrives first */
export const TOOL_CALL_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

/**
 * JSON-RPC-style requests in both directions over one WebSocket, between the daemon and a thin process (after hello/welcome). `Out` is what this side calls, `In` what it answers
 */
export class RpcPeer<Out extends MethodMap, In extends MethodMap> {
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
      cleanupSignal?: () => void;
    }
  >();
  private activeHandlers = new Set<AbortController>();
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private pongTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly ws: WebSocket,
    private readonly handlers: RpcHandlers<In>,
    options: RpcPeerOptions = {},
  ) {
    ws.on("error", (error) => {
      options.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    });
    ws.on("message", (data) => {
      this.clearPongTimer();
      this.onMessage(data);
    });
    ws.on("pong", () => this.clearPongTimer());
    ws.on("close", (code, reason) => {
      const reasonText = reason?.length ? ` ${reason.toString()}` : "";
      const suffix =
        typeof code === "number" && code > 0 && code !== 1005 && code !== 1006
          ? ` (${code}${reasonText})`
          : "";
      const error = new Error(`Connection closed${suffix}`);
      this.abortActiveHandlers(error);
      this.rejectAll(error);
    });

    const intervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    const timeoutMs =
      options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    if (intervalMs > 0 && typeof ws.ping === "function") {
      this.heartbeatTimer = setInterval(() => {
        if (!this.open) {
          this.stopHeartbeat();
          return;
        }
        if (this.pongTimer) {
          return;
        }
        try {
          this.ws.ping();
        } catch {
          this.terminateDeadSocket();
          return;
        }
        this.pongTimer = setTimeout(() => {
          this.pongTimer = undefined;
          this.terminateDeadSocket();
        }, timeoutMs);
        this.pongTimer.unref?.();
      }, intervalMs);
      this.heartbeatTimer.unref?.();
    }
  }

  get open(): boolean {
    return this.ws.readyState === this.ws.OPEN;
  }

  /** Requests awaiting a response */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Rejects after `timeoutMs` (`RPC_TIMEOUT_MS` by default) without a response */
  request<M extends keyof Out & string>(
    method: M,
    params: Out[M]["params"],
    {
      timeoutMs = RPC_TIMEOUT_MS,
      signal,
    }: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Out[M]["result"]> {
    if (!this.open) {
      return Promise.reject(new Error("Connection closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error(`Request ${method} cancelled`),
      );
    }
    const id = this.nextId++;
    const message: RpcRequest = { id, method, params };
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      return Promise.reject(new Error("Connection closed"));
    }
    return new Promise((resolve, reject) => {
      let cleanupSignal: (() => void) | undefined;
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.cleanupSignal?.();
          reject(
            new Error(`No answer to ${method} within ${seconds(timeoutMs)}`),
          );
        }
      }, timeoutMs);
      timer.unref?.();
      if (signal) {
        const onAbort = () => {
          const entry = this.pending.get(id);
          if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error(`Request ${method} cancelled`),
            );
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupSignal = () => signal.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, {
        resolve: resolve as (result: unknown) => void,
        reject,
        timer,
        cleanupSignal,
      });
    });
  }

  close(code?: number, reason?: string) {
    this.stopHeartbeat();
    this.ws.close(code, reason);
  }

  private clearPongTimer() {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = undefined;
    }
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.clearPongTimer();
  }

  private terminateDeadSocket() {
    this.stopHeartbeat();
    try {
      this.ws.terminate();
    } catch {
      // Ignore socket termination errors
    }
    const error = new Error("Connection closed");
    this.abortActiveHandlers(error);
    this.rejectAll(error);
  }

  private abortActiveHandlers(error: Error) {
    for (const controller of this.activeHandlers) {
      if (!controller.signal.aborted) {
        controller.abort(error);
      }
    }
    this.activeHandlers.clear();
  }

  private onMessage(data: RawData) {
    let message: Partial<
      RpcRequest & {
        type: string;
        ts?: number;
        result: unknown;
        error: RpcErrorPayload;
      }
    >;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.type === "ping") {
      if (this.open) {
        try {
          this.ws.send(
            JSON.stringify({
              type: "pong",
              ...(message.ts !== undefined ? { ts: message.ts } : {}),
            }),
          );
        } catch {
          // Socket closed mid-pong
        }
      }
      return;
    }
    if (message.type === "pong") {
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    if (typeof message.method === "string") {
      void this.answer(message.id, message.method, message.params);
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    pending.cleanupSignal?.();
    if (message.error) {
      const errPayload = message.error;
      const hasMeta =
        errPayload.code !== undefined ||
        errPayload.retryable !== undefined ||
        errPayload.retryAfterMs !== undefined ||
        errPayload.details !== undefined;
      pending.reject(
        hasMeta ? new RpcCallError(errPayload) : new Error(errPayload.message),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  private async answer(id: number, method: string, params: unknown) {
    let response: RpcResponse;
    const handler = (
      this.handlers as Record<
        string,
        (params: unknown, context?: RpcRequestContext) => Promise<unknown>
      >
    )[method];
    if (!handler) {
      response = { id, error: { message: `Unknown method: ${method}` } };
    } else {
      const controller = new AbortController();
      this.activeHandlers.add(controller);
      try {
        response = {
          id,
          result: await handler(params, { signal: controller.signal }),
        };
      } catch (error) {
        response = { id, error: toRpcErrorPayload(error) };
      } finally {
        this.activeHandlers.delete(controller);
      }
    }
    if (this.open) {
      try {
        this.ws.send(JSON.stringify(response));
      } catch {
        // Socket closed while sending response
      }
    }
  }

  private rejectAll(error: Error) {
    this.stopHeartbeat();
    for (const { reject, timer, cleanupSignal } of this.pending.values()) {
      clearTimeout(timer);
      cleanupSignal?.();
      reject(error);
    }
    this.pending.clear();
  }
}

function toRpcErrorPayload(error: unknown): RpcErrorPayload {
  const payload: RpcErrorPayload = { message: errorMessage(error) };
  if (error && typeof error === "object") {
    const structured = error as {
      code?: unknown;
      retryable?: unknown;
      retryAfterMs?: unknown;
      details?: unknown;
    };
    if (typeof structured.code === "string") payload.code = structured.code;
    if (typeof structured.retryable === "boolean")
      payload.retryable = structured.retryable;
    if (
      typeof structured.retryAfterMs === "number" &&
      Number.isFinite(structured.retryAfterMs)
    ) {
      payload.retryAfterMs = structured.retryAfterMs;
    }
    if (
      structured.details &&
      typeof structured.details === "object" &&
      !Array.isArray(structured.details)
    ) {
      payload.details = structured.details as Record<string, unknown>;
    }
  }
  return payload;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `30 s`, `5 min` */
export function seconds(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0
    ? `${ms / 60_000} min`
    : `${Math.round(ms / 1000)} s`;
}

/** Rejects with `message` if `promise` doesn't settle within `ms` */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
  options?: { onTimeout?: () => void },
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        try {
          options?.onTimeout?.();
        } catch {
          // Ignore callback errors on timeout
        }
        reject(new Error(message));
      }, ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}
