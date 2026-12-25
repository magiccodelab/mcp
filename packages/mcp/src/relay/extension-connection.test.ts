import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";

import {
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PROTOCOL_VERSION,
} from "@browsermcp/protocol";

import { generateIdentity, pairingKey } from "@/daemon/identity";
import {
  CDP_LONG_REQUEST_TIMEOUT_MS,
  CDP_REQUEST_TIMEOUT_MS,
  CDP_TEARDOWN_TIMEOUT_MS,
  cdpTimeoutForMethod,
  ExtensionConnection,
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
    requestTimeoutMs?: number;
  } = {},
) {
  const ws = new FakeExtensionSocket();
  const acceptPromise = ExtensionConnection.accept(ws as unknown as WebSocket, {
    daemonVersion: "2.7.1",
    identity: pairingKey(generateIdentity()),
    port: 9010,
    log: () => {},
    pingIntervalMs: 0,
    silenceTimeoutMs: 0,
    ...options,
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
        capabilities: [],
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
});
