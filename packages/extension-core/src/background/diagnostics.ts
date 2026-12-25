import type {
  DiagnosticEvent,
  DiagnosticEventLevel,
  ExtensionDiagnostics,
} from "@browsermcp/protocol";

import {
  type PersistedDiagnosticsState,
  diagnosticsStateItem,
} from "../storage";

export const MAX_DIAGNOSTIC_EVENTS = 100;
const MAX_DETAIL_LENGTH = 500;
/** Coalesce frequent diagnostic writes into a single `chrome.storage.session` write */
const FLUSH_DEBOUNCE_MS = 3_000;

export type DiagnosticEventInput = {
  type: string;
  level?: DiagnosticEventLevel;
  detail?: string;
  data?: Record<string, unknown>;
  ts?: number;
};

/**
 * Per-instance diagnostics ring buffer backed by an in-memory buffer with throttled
 * persistence to `chrome.storage.session`. Avoids hammering Browser Process storage IPC
 * on high-frequency events while preserving disconnect history across MV3 SW restarts
 * and flushing synchronously on `flush()` / `snapshot()`.
 */
export class ExtensionDiagnosticsStore {
  #state: PersistedDiagnosticsState | null = null;
  #hydrated: Promise<PersistedDiagnosticsState> | null = null;
  #pendingOps: Array<(state: PersistedDiagnosticsState) => void> = [];
  #dirty = false;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #writeQueue: Promise<void> = Promise.resolve();
  readonly #flushDebounceMs: number;

  constructor(options: { flushDebounceMs?: number } = {}) {
    this.#flushDebounceMs = options.flushDebounceMs ?? FLUSH_DEBOUNCE_MS;
  }

  record(event: DiagnosticEventInput): void {
    const entry: DiagnosticEvent = {
      ts: event.ts ?? Date.now(),
      type: event.type,
      ...(event.level !== undefined && { level: event.level }),
      ...(event.detail !== undefined && {
        detail: truncateDetail(event.detail),
      }),
      ...(event.data !== undefined && { data: event.data }),
    };
    this.#apply((state) => {
      state.recentEvents.push(entry);
      if (state.recentEvents.length > MAX_DIAGNOSTIC_EVENTS) {
        state.recentEvents.splice(
          0,
          state.recentEvents.length - MAX_DIAGNOSTIC_EVENTS,
        );
      }
    });
  }

  noteDisconnect(reason: string): void {
    const normalized = truncateDetail(reason);
    this.#apply((state) => {
      state.lastDisconnectReason = normalized;
    });
  }

  noteReconnect(): void {
    this.#apply((state) => {
      state.reconnectCount += 1;
    });
  }

  async flush(): Promise<void> {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const state = await this.#ensureHydrated();
    if (!this.#dirty) {
      await this.#writeQueue;
      return;
    }
    this.#dirty = false;
    const snapshot: PersistedDiagnosticsState = {
      reconnectCount: state.reconnectCount,
      lastDisconnectReason: state.lastDisconnectReason,
      recentEvents: [...state.recentEvents],
    };
    const run = async () => {
      await diagnosticsStateItem.setValue(snapshot);
    };
    this.#writeQueue = this.#writeQueue.then(run, run).catch(() => {});
    await this.#writeQueue;
  }

  dispose(): void {
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
  }

  async snapshot(meta: {
    extensionVersion: string;
    protocolVersion: number;
    instanceId: string;
    browserId?: string;
    swStartedAt: number;
    wsConnectedAt: number | null;
    attachedTabIds: number[];
    maxEvents?: number;
  }): Promise<ExtensionDiagnostics> {
    await this.flush();
    const persisted =
      this.#state ??
      (await diagnosticsStateItem.getValue().catch(() => ({
        reconnectCount: 0,
        lastDisconnectReason: null,
        recentEvents: [] as DiagnosticEvent[],
      })));
    const allEvents = Array.isArray(persisted.recentEvents)
      ? persisted.recentEvents
      : [];
    const cap =
      typeof meta.maxEvents === "number" && Number.isFinite(meta.maxEvents)
        ? Math.max(
            0,
            Math.min(MAX_DIAGNOSTIC_EVENTS, Math.floor(meta.maxEvents)),
          )
        : MAX_DIAGNOSTIC_EVENTS;
    const recentEvents = cap === 0 ? [] : allEvents.slice(-cap);
    return {
      extensionVersion: meta.extensionVersion,
      protocolVersion: meta.protocolVersion,
      instanceId: meta.instanceId,
      ...(meta.browserId !== undefined && { browserId: meta.browserId }),
      swStartedAt: meta.swStartedAt,
      wsConnectedAt: meta.wsConnectedAt,
      reconnectCount:
        typeof persisted.reconnectCount === "number"
          ? persisted.reconnectCount
          : 0,
      lastDisconnectReason: persisted.lastDisconnectReason ?? null,
      attachedTabIds: [...meta.attachedTabIds],
      recentEvents,
    };
  }

  #apply(mutate: (state: PersistedDiagnosticsState) => void): void {
    if (this.#state) {
      mutate(this.#state);
      this.#dirty = true;
      this.#scheduleFlush();
      return;
    }
    this.#pendingOps.push(mutate);
    void this.#ensureHydrated().then(() => {
      this.#scheduleFlush();
    });
  }

  #ensureHydrated(): Promise<PersistedDiagnosticsState> {
    if (this.#state) {
      return Promise.resolve(this.#state);
    }
    if (!this.#hydrated) {
      this.#hydrated = diagnosticsStateItem
        .getValue()
        .catch(() => ({
          reconnectCount: 0,
          lastDisconnectReason: null,
          recentEvents: [] as DiagnosticEvent[],
        }))
        .then((current) => {
          const state: PersistedDiagnosticsState = {
            reconnectCount:
              typeof current.reconnectCount === "number"
                ? current.reconnectCount
                : 0,
            lastDisconnectReason: current.lastDisconnectReason ?? null,
            recentEvents: Array.isArray(current.recentEvents)
              ? [...current.recentEvents]
              : [],
          };
          const ops = this.#pendingOps.splice(0, this.#pendingOps.length);
          for (const op of ops) {
            op(state);
          }
          if (ops.length > 0) {
            this.#dirty = true;
          }
          this.#state = state;
          return state;
        });
    }
    return this.#hydrated;
  }

  #scheduleFlush(): void {
    if (!this.#dirty || this.#flushTimer !== undefined) {
      return;
    }
    if (this.#flushDebounceMs <= 0) {
      void this.flush();
      return;
    }
    this.#flushTimer = setTimeout(() => {
      this.#flushTimer = undefined;
      void this.flush();
    }, this.#flushDebounceMs);
  }
}

function truncateDetail(detail: string): string {
  return detail.length > MAX_DETAIL_LENGTH
    ? `${detail.slice(0, MAX_DETAIL_LENGTH - 1)}…`
    : detail;
}
