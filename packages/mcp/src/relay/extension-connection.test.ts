import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";

import {
  CANCEL_CAPABILITY,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PROTOCOL_VERSION,
  STRUCTURED_ERRORS_CAPABILITY,
} from "@browsermcp/protocol";

import { generateIdentity, pairingKey } from "@/daemon/identity";
import {
  CDP_LONG_REQUEST_TIMEOUT_MS,
  CDP_REQUEST_TIMEOUT_MS,
  CDP_TEARDOWN_TIMEOUT_MS,
  cdpTimeoutForMethod,
  ExtensionConnection,
  ExtensionRpcError,
} from "@/relay/extension-connection";

class FakeExtensionSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }

  terminate() {
    this.close(1006, "terminated");
  }
}

async function createAcceptedConnection(
  options: {
    maxBufferedBytes?: number;
    backpressureWaitMs?: number;
    requestTimeoutMs?: number;
    pingIntervalMs?: number;
    pingTimeoutMs?: number;
    silenceTimeoutMs?: number;
    maxMissedPongs?: number;
    capabilities?: string[];
  } = {},
) {
  const { capabilities, ...connOptions } = options;
  const ws = new FakeExtensionSocket();
  const acceptPromise = ExtensionConnection.accept(ws as unknown as WebSocket, {
    daemonVersion: "2.7.1",
    identity: pairingKey(generateIdentity()),
    port: 9010,
    log: () => {},
    pingIntervalMs: 0,
    silenceTimeoutMs: 0,
    ...connOptions,
  });
  ws.emit(
    "message",
    Buffer.from(
      JSON.stringify({
        type: "hello",
        protocol: RELAY_PROTOCOL_VERSION,
        extensionVersion: "2.4.1",
        browser: {
          name: "Chrome",
          version: "146.0.0.0",
          userAgent: "Mozilla/5.0 Chrome/146",
        },
        capabilities: capabilities ?? [],
        challenge: Buffer.alloc(32, 1).toString("base64"),
        state: { tabs: [], paused: false, pairing: "paired" },
      }),
    ),
  );
  const connection = await acceptPromise;
  ws.sent.length = 0;
  return { ws, connection };
}

describe("ExtensionConnection tiered timeouts, frame size limit, and backpressure", () => {
  it("computes tiered CDP timeouts by method", () => {
    expect(cdpTimeoutForMethod("Page.stopScreencast")).toBe(
      CDP_TEARDOWN_TIMEOUT_MS,
    );
    expect(cdpTimeoutForMethod("Runtime.runIfWaitingForDebugger")).toBe(
      CDP_TEARDOWN_TIMEOUT_MS,
    );
    expect(cdpTimeoutForMethod("Network.disable")).toBe(
      CDP_TEARDOWN_TIMEOUT_MS,
    );
    expect(
      cdpTimeoutForMethod("Emulation.setFocusEmulationEnabled", {
        enabled: false,
      }),
    ).toBe(CDP_TEARDOWN_TIMEOUT_MS);
    expect(
      cdpTimeoutForMethod("Emulation.setFocusEmulationEnabled", {
        enabled: true,
      }),
    ).toBe(CDP_REQUEST_TIMEOUT_MS);
    expect(cdpTimeoutForMethod("Runtime.evaluate")).toBe(
      CDP_LONG_REQUEST_TIMEOUT_MS,
    );
    expect(cdpTimeoutForMethod("Page.captureScreenshot")).toBe(
      CDP_LONG_REQUEST_TIMEOUT_MS,
    );
    expect(cdpTimeoutForMethod("Page.reload")).toBe(
      CDP_LONG_REQUEST_TIMEOUT_MS,
    );
    expect(cdpTimeoutForMethod("DOM.getDocument")).toBe(CDP_REQUEST_TIMEOUT_MS);
  });

  it("times out teardown CDP commands quickly without waiting 45s or 5m", async () => {
    vi.useFakeTimers();
    try {
      const { connection } = await createAcceptedConnection();
      const promise = connection.request("cdp", {
        tabId: 1,
        method: "Page.stopScreencast",
      });
      const caught = promise.catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(CDP_TEARDOWN_TIMEOUT_MS + 50);
      expect(await caught).toMatch(/didn't answer Page\.stopScreencast/i);
      expect(connection.pendingCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects outbound payloads exceeding RELAY_MAX_MESSAGE_BYTES before calling ws.send()", async () => {
    const { ws, connection } = await createAcceptedConnection();
    const huge = "x".repeat(RELAY_MAX_MESSAGE_BYTES + 1024);
    await expect(
      connection.request("cdp", {
        tabId: 1,
        method: "Runtime.evaluate",
        params: { expression: huge },
      }),
    ).rejects.toThrow(/relay limit/i);
    expect(ws.sent).toHaveLength(0);
    expect(connection.pendingCount).toBe(0);
  });

  it("enforces ws.bufferedAmount backpressure for regular requests while allowing teardown detach/stop commands through", async () => {
    const { ws, connection } = await createAcceptedConnection({
      maxBufferedBytes: 1024,
    });
    ws.bufferedAmount = 2048;

    await expect(
      connection.request("cdp", { tabId: 1, method: "DOM.getDocument" }),
    ).rejects.toThrow(/saturated/i);
    expect(ws.sent).toHaveLength(0);

    // Critical teardown commands bypass backpressure so debugger release still succeeds
    const detachPromise = connection.request("detach", { tabId: 1 });
    expect(ws.sent).toHaveLength(1);
    const detachFrame = JSON.parse(ws.sent[0]!) as { id: number };
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "response", id: detachFrame.id })),
    );
    await expect(detachPromise).resolves.toBeUndefined();

    const stopScreencastPromise = connection.request("cdp", {
      tabId: 1,
      method: "Page.stopScreencast",
    });
    expect(ws.sent).toHaveLength(2);
    const stopFrame = JSON.parse(ws.sent[1]!) as { id: number };
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({ type: "response", id: stopFrame.id, result: {} }),
      ),
    );
    await expect(stopScreencastPromise).resolves.toEqual({});
  });

  it("deserializes structured ExtensionRpcError metadata and supports AbortSignal cancellation frames", async () => {
    const { ws, connection } = await createAcceptedConnection({
      capabilities: [CANCEL_CAPABILITY, STRUCTURED_ERRORS_CAPABILITY],
    });

    const p1 = connection.request("nativeGetTab", { tabId: 99 });
    const req1 = JSON.parse(ws.sent[0]!) as { id: number };
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "response",
          id: req1.id,
          error: "Tabs cannot be edited right now",
          errorCode: "TRANSIENT_CHROME_LOCK",
          retryable: true,
          retryAfterMs: 120,
          details: { tabId: 99 },
        }),
      ),
    );
    try {
      await p1;
      expect.unreachable("should reject");
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionRpcError);
      const rpcErr = error as ExtensionRpcError;
      expect(rpcErr.code).toBe("TRANSIENT_CHROME_LOCK");
      expect(rpcErr.retryable).toBe(true);
      expect(rpcErr.retryAfterMs).toBe(120);
      expect(rpcErr.details).toEqual({ tabId: 99 });
    }

    const abort = new AbortController();
    const p2 = connection.request(
      "nativeWait",
      { tabId: 1, selector: "#slow" },
      { timeoutMs: 10_000, signal: abort.signal },
    );
    const req2 = JSON.parse(ws.sent[1]!) as { id: number };
    abort.abort(new Error("Caller disconnected"));
    await expect(p2).rejects.toMatchObject({
      code: "CANCELLED",
      message: "Caller disconnected",
    });
    const cancelFrame = JSON.parse(ws.sent[2]!) as {
      type: string;
      id: number;
      reason?: string;
    };
    expect(cancelFrame).toEqual({
      type: "cancel",
      id: req2.id,
      reason: "aborted",
    });
    expect(connection.pendingCount).toBe(0);
  });

  it("terminates dead connections after consecutive missed pongs without waiting for 60s silence timeout and ignores id-less pongs for ID probes", async () => {
    vi.useFakeTimers();
    try {
      const { ws, connection } = await createAcceptedConnection({
        pingIntervalMs: 100,
        pingTimeoutMs: 40,
        silenceTimeoutMs: 60_000,
        maxMissedPongs: 2,
      });

      // An id-less pong must NOT satisfy an ID-tagged probe ping
      const probe = connection.ping(40);
      ws.emit("message", Buffer.from(JSON.stringify({ type: "pong" })));
      await vi.advanceTimersByTimeAsync(50);
      expect(await probe).toBe(false);

      // Two consecutive missed interval pings close the connection promptly
      await vi.advanceTimersByTimeAsync(350);
      expect(connection.open).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records lastPingRttMs on matching pong and handles handshake socket errors cleanly", async () => {
    const { ws, connection } = await createAcceptedConnection();
    const pingPromise = connection.ping(1000);
    const pingFrame = JSON.parse(ws.sent[0]!) as { id: number };
    ws.emit(
      "message",
      Buffer.from(JSON.stringify({ type: "pong", id: pingFrame.id })),
    );
    expect(await pingPromise).toBe(true);
    expect(connection.lastPingRttMs).toBeGreaterThanOrEqual(0);

    // Socket error before hello rejects accept() instead of crashing the process
    const brokenWs = new FakeExtensionSocket();
    const acceptPromise = ExtensionConnection.accept(
      brokenWs as unknown as WebSocket,
      {
        daemonVersion: "2.7.1",
        identity: pairingKey(generateIdentity()),
        port: 9010,
        log: () => {},
      },
    );
    brokenWs.emit("error", new Error("ECONNRESET"));
    await expect(acceptPromise).rejects.toThrow("ECONNRESET");
  });
});
