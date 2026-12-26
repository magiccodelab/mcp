import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LEGACY_SERVER_MESSAGE,
  RELAY_APP_HEARTBEAT_INTERVAL_MS,
  RELAY_APP_SILENCE_TIMEOUT_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PORTS,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  RelayUpdateReason,
} from "@browsermcp/protocol";

import type { ConnectionStatus } from "../types";
import { RelayConnection, type RelayConnectionOptions } from "./connection";
import {
  FakeWebSocket,
  type FakePort,
  createDaemonKey,
  createFakeFetch,
  welcome,
} from "./fake-daemon.test-helper";
import { verifyDaemonSignature } from "./pairing";

function setup(
  ports: Record<number, FakePort>,
  overrides: Partial<RelayConnectionOptions> = {},
) {
  const fetch = createFakeFetch(ports);
  const statuses: ConnectionStatus[] = [];
  const legacy: boolean[] = [];
  const options: RelayConnectionOptions = {
    getPorts: async () => RELAY_PORTS,
    createHello: async (challenge) => ({
      type: "hello",
      protocol: RELAY_PROTOCOL_VERSION,
      extensionVersion: "2.0.0",
      browser: { name: "Chrome", version: "142", userAgent: "test" },
      capabilities: [],
      challenge,
      state: { tabs: [], paused: false, pairing: "pending" },
    }),
    verifyWelcome: (message, challenge, port) =>
      verifyDaemonSignature({
        challenge,
        port,
        publicKey: message.publicKey,
        pairingCommitment: message.pairingCommitment,
        signature: message.signature,
      }),
    isPaired: vi.fn(async () => false),
    onWelcome: vi.fn(async () => {}),
    onRequest: vi.fn(async () => "result"),
    setStatus: async (status) => void statuses.push(status),
    setLegacyServer: async (present) => void legacy.push(present),
    onDisconnect: vi.fn(),
    fetch,
    WebSocket: FakeWebSocket as unknown as typeof WebSocket,
    ...overrides,
  };
  const connection = new RelayConnection(options);
  return { connection, fetch, statuses, legacy, options };
}

/** The ports probed with CORS, in order */
function probedPorts(fetch: ReturnType<typeof createFakeFetch>) {
  return fetch.calls
    .filter((call) => call.mode !== "no-cors")
    .map((call) => Number(new URL(call.url).port));
}

describe("the connection to the daemon", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("probes 9010–9012 with CORS, and only probes 9009 without it", async () => {
    const { connection, fetch, statuses } = setup({});
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);

    expect(probedPorts(fetch)).toEqual([...RELAY_PORTS]);
    expect(fetch.calls.filter((call) => call.mode === "no-cors")).toEqual([
      { url: "http://localhost:9009/", mode: "no-cors" },
    ]);
    expect(statuses.at(-1)).toEqual({ state: "searching" });
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("retries with exponential backoff capped at 30 seconds", async () => {
    const { connection, fetch } = setup({});
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const rounds = () => probedPorts(fetch).length / RELAY_PORTS.length;

    expect(rounds()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rounds()).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(rounds()).toBe(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rounds()).toBe(4);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rounds()).toBe(5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(rounds()).toBe(6);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(rounds()).toBe(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(rounds()).toBe(7);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rounds()).toBe(8);
  });

  it("connects to the first port with a daemon, and a port set in storage replaces the list", async () => {
    const { connection, fetch } = setup(
      { 9011: "daemon", 9012: "daemon" },
      { getPorts: async () => [9010, 9011, 9012] },
    );
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    // Probes configured ports concurrently while still connecting to the highest-priority port that answered (9011 before 9012)
    expect(probedPorts(fetch)).toEqual([9010, 9011, 9012]);
    expect(FakeWebSocket.latest("ws://127.0.0.1")?.url).toBe(
      "ws://127.0.0.1:9011/extension",
    );

    FakeWebSocket.reset();
    const custom = setup({ 9123: "daemon" }, { getPorts: async () => [9123] });
    custom.connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    expect(probedPorts(custom.fetch)).toEqual([9123]);
    expect(FakeWebSocket.latest("ws://127.0.0.1")?.url).toBe(
      "ws://127.0.0.1:9123/extension",
    );
  });

  it("says hello with a challenge, checks the welcome's signature, and answers pings and requests", async () => {
    const { connection, options } = setup({ 9010: "daemon" });
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.latest("9010")!;
    ws.open();
    await vi.advanceTimersByTimeAsync(0);

    const [hello] = ws.messages("hello");
    expect(atob(hello.challenge)).toHaveLength(32);

    await welcome(ws, await createDaemonKey());
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());
    expect(connection.isWelcomed).toBe(true);

    ws.receive({ type: "ping", id: 7 });
    ws.receive({
      type: "request",
      id: 1,
      method: "closeTab",
      params: { tabId: 3 },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(ws.messages("pong")).toEqual([{ type: "pong", id: 7 }]);
    expect(options.onRequest).toHaveBeenCalledWith(
      {
        method: "closeTab",
        params: { tabId: 3 },
      },
      expect.any(AbortSignal),
    );
    expect(ws.messages("response")).toEqual([
      { type: "response", id: 1, result: "result" },
    ]);
  });

  it("closes the connection when the signature doesn't verify, and says so", async () => {
    const { connection, options, statuses } = setup({ 9010: "daemon" });
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.latest("9010")!;
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    await welcome(ws, await createDaemonKey(), { badSignature: true });
    await vi.waitFor(() => expect(ws.readyState).toBe(FakeWebSocket.CLOSED));

    expect(options.onWelcome).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({ state: "untrusted" });
    expect(connection.isWelcomed).toBe(false);
  });

  it("rejects a signature made for another port, as when a program on one port relays the challenge to the daemon on another", async () => {
    const { connection, options, statuses } = setup({ 9010: "daemon" });
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.latest("9010")!;
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    await welcome(ws, await createDaemonKey(), { port: 9011 });
    await vi.waitFor(() => expect(ws.readyState).toBe(FakeWebSocket.CLOSED));

    expect(options.onWelcome).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({ state: "untrusted" });
    // Its nonce never reaches a daemon that didn't prove its key
    expect(ws.messages("pairingNonce")).toEqual([]);
  });

  /** Connects to a daemon on 9010 and answers `hello` with `welcome` */
  async function connectAndWelcome(
    ...args: [Parameters<typeof setup>[1]?, Parameters<typeof welcome>[2]?]
  ) {
    const [overrides, welcomeOptions] = args;
    const started = setup({ 9010: "daemon" }, overrides);
    started.connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.latest("9010")!;
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    const key = await createDaemonKey();
    const daemon = await welcome(ws, key, welcomeOptions);
    return { ...started, ws, key, daemon };
  }

  it("for a key the user didn't allow, sends its nonce after the signed commitment, and computes the code the daemon does", async () => {
    const { ws, key, daemon, options } = await connectAndWelcome();
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());

    expect(options.isPaired).toHaveBeenCalledWith(key.publicKey);
    const [sent] = ws.messages("pairingNonce");
    expect(atob(sent!.nonce)).toHaveLength(32);
    const code = await daemon.code();
    expect(code).toMatch(/^\d{3} \d{3}$/);
    expect(options.onWelcome).toHaveBeenCalledWith(daemon.message, 9010, code);
    // The extension's nonce follows `hello` and comes before anything else
    expect(
      ws.sent.map((message) => (message as { type: string }).type),
    ).toEqual(["hello", "pairingNonce"]);
  });

  it("skips the exchange for a key the user allowed", async () => {
    const { ws, daemon, options } = await connectAndWelcome({
      isPaired: vi.fn(async () => true),
    });
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());
    expect(options.onWelcome).toHaveBeenCalledWith(daemon.message, 9010, null);
    expect(ws.messages("pairingNonce")).toEqual([]);
  });

  it("treats a daemon whose reveal doesn't match its commitment as untrusted", async () => {
    const { ws, options, statuses, connection } = await connectAndWelcome(
      {},
      { badReveal: true },
    );
    await vi.waitFor(() => expect(ws.readyState).toBe(FakeWebSocket.CLOSED));

    expect(ws.messages("pairingNonce")).toHaveLength(1);
    expect(options.onWelcome).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({ state: "untrusted" });
    expect(ws.closedWith?.code).toBe(4900);
    expect(connection.isWelcomed).toBe(false);
  });

  it("closes and retries when the daemon doesn't reveal its nonce in time", async () => {
    const { ws, options, statuses } = await connectAndWelcome(
      {},
      { reveal: false },
    );
    await vi.waitFor(() => expect(ws.messages("pairingNonce")).toHaveLength(1));
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ws.closedWith?.code).toBeUndefined();
    expect(options.onWelcome).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toEqual({ state: "searching" });
  });

  it("sends a fresh nonce on each connection, so each gets a fresh code", async () => {
    const { ws, daemon, options, connection } = await connectAndWelcome();
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalledTimes(1));
    ws.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const again = FakeWebSocket.latest("9010")!;
    expect(again).not.toBe(ws);
    again.open();
    await vi.advanceTimersByTimeAsync(0);
    const secondDaemon = await welcome(again, await createDaemonKey());
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalledTimes(2));

    expect(again.messages("pairingNonce")[0]!.nonce).not.toBe(
      ws.messages("pairingNonce")[0]!.nonce,
    );
    const [first, second] = vi
      .mocked(options.onWelcome)
      .mock.calls.map((call) => call[2]);
    expect(first).toBe(await daemon.code());
    expect(second).toBe(await secondDaemon.code());
    connection.stop();
  });

  it("still answers requests, with an error, when handling the welcome failed", async () => {
    const onRequest = vi.fn(async () => {
      throw new Error("Not paired");
    });
    const { connection } = setup(
      { 9010: "daemon" },
      {
        onWelcome: vi.fn(async () => {
          throw new Error("Storage failed");
        }),
        onRequest,
      },
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.latest("9010")!;
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    await welcome(ws, await createDaemonKey());
    ws.receive({
      type: "request",
      id: 1,
      method: "closeTab",
      params: { tabId: 3 },
    });
    await vi.waitFor(() =>
      expect(ws.messages("response")).toEqual([
        { type: "response", id: 1, error: "Not paired" },
      ]),
    );
  });

  it.each([
    [
      RelayCloseCode.unsupportedProtocol,
      RelayUpdateReason.updateExtension,
      { state: "updateExtension" },
    ],
    [
      RelayCloseCode.unsupportedProtocol,
      RelayUpdateReason.updateServer,
      { state: "updateServer" },
    ],
    [RelayCloseCode.shuttingDown, "", { state: "searching" }],
  ])(
    "on close code %i (%s) shows %o and keeps retrying",
    async (code, reason, status) => {
      const { connection, statuses, options } = setup({ 9010: "daemon" });
      connection.ensureRunning();
      await vi.advanceTimersByTimeAsync(0);
      const ws = FakeWebSocket.latest("9010")!;
      ws.open();
      await vi.advanceTimersByTimeAsync(0);
      ws.serverClose(code, reason);
      await vi.advanceTimersByTimeAsync(0);

      expect(statuses.at(-1)).toEqual(status);
      expect(options.onDisconnect).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
    },
  );

  it("after the daemon chose another browser (4002), tries again only from the watchdog or the popup, so two browsers don't take turns", async () => {
    const { connection, statuses } = setup({ 9010: "daemon" });
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.latest("9010")!;
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    ws.serverClose(RelayCloseCode.anotherBrowser);
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toEqual({ state: "anotherBrowser" });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeWebSocket.instances).toHaveLength(1);

    connection.watchdog();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.latest("9010")!.serverClose(RelayCloseCode.anotherBrowser);
    await vi.advanceTimersByTimeAsync(0);
    connection.connectNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it("asks to update the server or the extension when the status's protocol doesn't match, without connecting", async () => {
    const { connection, statuses } = setup(
      {},
      {
        fetch: createFakeFetch(
          { 9010: "daemon" },
          { protocol: 0, minProtocol: 0, version: "1.9.0" },
        ),
      },
    );
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toEqual({
      state: "updateServer",
      daemonVersion: "1.9.0",
    });

    const newer = setup(
      {},
      {
        fetch: createFakeFetch(
          { 9010: "daemon" },
          { protocol: 9, minProtocol: 9, version: "3.0.0" },
        ),
      },
    );
    newer.connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    expect(newer.statuses.at(-1)).toEqual({
      state: "updateExtension",
      daemonVersion: "3.0.0",
    });
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("restarts the loop from the watchdog, and closes a connection that went silent", async () => {
    const { connection, fetch, options } = setup({ 9010: "daemon" });
    connection.watchdog();
    await vi.advanceTimersByTimeAsync(0);
    expect(probedPorts(fetch)).toEqual([9010, 9011, 9012]);

    const ws = FakeWebSocket.latest("9010")!;
    ws.open();
    await vi.advanceTimersByTimeAsync(0);
    await welcome(ws, await createDaemonKey());
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());

    await vi.advanceTimersByTimeAsync(30_000);
    connection.watchdog();
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    await vi.advanceTimersByTimeAsync(31_000);
    connection.watchdog();
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
  });

  it("answers every command of a 0.1.x server on 9009 with the update message, alongside a 2.0 daemon", async () => {
    const { connection, legacy } = setup({ 9009: "legacy", 9010: "daemon" });
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);

    const old = FakeWebSocket.latest("ws://localhost:9009")!;
    expect(old.url).toBe("ws://localhost:9009");
    old.open();
    expect(legacy).toEqual([true]);
    old.receive({ id: "abc", type: "browser_snapshot", payload: {} });
    old.receive({ id: "def", type: "getUrl", payload: undefined });

    expect(old.sent).toEqual([
      {
        id: expect.any(String),
        type: "messageResponse",
        payload: { requestId: "abc", error: LEGACY_SERVER_MESSAGE },
      },
      {
        id: expect.any(String),
        type: "messageResponse",
        payload: { requestId: "def", error: LEGACY_SERVER_MESSAGE },
      },
    ]);
    // The 2.0 daemon still gets its own connection
    expect(FakeWebSocket.latest("9010/extension")).toBeDefined();
  });

  it("doesn't flag the legacy port when nothing speaks WebSocket there, and clears the flag when it's free", async () => {
    const { connection, fetch, legacy } = setup({ 9009: "other" });
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    FakeWebSocket.latest("9009")!.fail();
    expect(legacy).toEqual([]);

    // It doesn't open another WebSocket there on every retry
    await vi.advanceTimersByTimeAsync(3000);
    expect(
      FakeWebSocket.instances.filter((ws) => ws.url.includes("9009")),
    ).toHaveLength(1);

    fetch.ports[9009] = "none";
    await vi.advanceTimersByTimeAsync(5000);
    expect(legacy.at(-1)).toBe(false);
  });

  it("keeps idle connections alive with WebSocket traffic and only records heartbeat failures", async () => {
    const diagnostics: string[] = [];
    const { connection, ws, options } = await connectAndWelcome({
      onDiagnostic: ({ type }) => void diagnostics.push(type),
    });
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());

    // Daemon ping with ts + id is echoed back faithfully
    ws.receive({ type: "ping", id: 9, ts: 123456 });
    expect(ws.messages("pong")).toEqual([{ type: "pong", id: 9, ts: 123456 }]);

    // After 20s, the extension sends an application-level ping.
    await vi.advanceTimersByTimeAsync(RELAY_APP_HEARTBEAT_INTERVAL_MS);
    const pings = ws.messages("ping");
    expect(pings).toHaveLength(1);
    expect(pings[0]).toMatchObject({
      type: "ping",
      id: 1,
      ts: expect.any(Number),
    });
    for (let interval = 1; interval <= 180; interval++) {
      const ping = ws.messages("ping").at(-1)!;
      expect(ping.id).toBe(interval);
      ws.receive({ type: "pong", id: ping.id, ts: ping.ts });
      await vi.advanceTimersByTimeAsync(RELAY_APP_HEARTBEAT_INTERVAL_MS);
    }
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    expect(diagnostics).not.toContain("ws_heartbeat_ping");
    expect(diagnostics).not.toContain("ws_heartbeat_pong");

    // Replying with pong keeps the connection alive well past 60s
    const latestPing = ws.messages("ping").at(-1)!;
    ws.receive({ type: "pong", id: latestPing.id, ts: latestPing.ts });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);

    // Silence exceeding RELAY_APP_SILENCE_TIMEOUT_MS (60s) closes automatically without needing watchdog()
    await vi.advanceTimersByTimeAsync(RELAY_APP_SILENCE_TIMEOUT_MS);
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    expect(diagnostics).toContain("ws_silence_timeout");
    connection.stop();
  });

  it("closes a socket stuck in CONNECTING after RELAY_CONNECT_TIMEOUT_MS and retries", async () => {
    const diagnostics: string[] = [];
    const { connection } = setup(
      { 9010: "daemon" },
      { onDiagnostic: (e) => void diagnostics.push(e.type) },
    );
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeWebSocket.latest("9010")!;
    expect(ws.readyState).toBe(FakeWebSocket.CONNECTING);

    await vi.advanceTimersByTimeAsync(RELAY_CONNECT_TIMEOUT_MS - 1);
    expect(ws.readyState).toBe(FakeWebSocket.CONNECTING);

    await vi.advanceTimersByTimeAsync(1);
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    expect(diagnostics).toContain("ws_connect_timeout");

    // Retries after backoff
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    connection.stop();
  });

  it("only resets reconnect backoff after a welcomed connection stays stable for 5s", async () => {
    const { connection, options } = setup({ 9010: "daemon" });
    connection.ensureRunning();
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeWebSocket.latest("9010")!;
    first.open();
    await vi.advanceTimersByTimeAsync(0);
    await welcome(first, await createDaemonKey());
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalledTimes(1));

    // Flap immediately (< 5s): first retry is 1000ms (attempt 0 -> 1)
    first.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    const second = FakeWebSocket.latest("9010")!;
    expect(second).not.toBe(first);
    second.open();
    await vi.advanceTimersByTimeAsync(0);
    await welcome(second, await createDaemonKey());
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalledTimes(2));

    // Flap again before 5s: backoff did NOT reset, so it waits 2000ms (not 1000ms)
    second.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    const third = FakeWebSocket.latest("9010")!;
    expect(FakeWebSocket.instances).toHaveLength(3);
    third.open();
    await vi.advanceTimersByTimeAsync(0);
    await welcome(third, await createDaemonKey());
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalledTimes(3));

    // Stay healthy >= 5s -> backoff resets to 0 (1000ms retry)
    await vi.advanceTimersByTimeAsync(5000);
    third.serverClose(1006);
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances).toHaveLength(4);
    connection.stop();
  });

  it("rejects oversized responses exceeding RELAY_MAX_MESSAGE_BYTES without triggering WS 1009 disconnect", async () => {
    const oversized = "x".repeat(RELAY_MAX_MESSAGE_BYTES + 1024);
    const diagnostics: string[] = [];
    const { connection, ws, options } = await connectAndWelcome({
      onRequest: vi.fn(async () => oversized),
      onDiagnostic: (e) => void diagnostics.push(e.type),
    });
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());

    ws.receive({
      type: "request",
      id: 42,
      method: "cdp",
      params: { tabId: 1, method: "Page.captureScreenshot" },
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    expect(diagnostics).toContain("ws_frame_oversized");
    expect(ws.messages("response")).toEqual([
      {
        type: "response",
        id: 42,
        error: expect.stringMatching(
          /exceeded the .* relay frame limit.*--offset.*--max/i,
        ),
      },
    ]);
    connection.stop();
  });

  it("measures multibyte UTF-8 length accurately without rejecting frames under 32 MiB", async () => {
    // 11M ASCII chars: length * 3 > 32 MiB (slow-path), yet real UTF-8 byte length is only ~11 MiB
    const largeAscii = "a".repeat(11 * 1024 * 1024);
    const { connection, ws, options } = await connectAndWelcome({
      onRequest: vi.fn(async () => largeAscii),
    });
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());

    ws.receive({
      type: "request",
      id: 43,
      method: "nativeExecuteScript",
      params: { tabId: 1, code: "() => ''" },
    });
    await vi.advanceTimersByTimeAsync(0);

    const responses = ws.messages("response");
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ type: "response", id: 43 });
    expect((responses[0] as { error?: string }).error).toBeUndefined();
    expect((responses[0] as { result?: string }).result?.length).toBe(
      largeAscii.length,
    );
    connection.stop();
  });

  it("sheds high-noise CDP events when ws.bufferedAmount exceeds the backpressure high-water mark while preserving critical events", async () => {
    const diagnostics: string[] = [];
    const { connection, ws, options } = await connectAndWelcome({
      maxBufferedBytes: 1024,
      onDiagnostic: (e) => void diagnostics.push(e.type),
    });
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());

    ws.bufferedAmount = 2048;
    connection.sendEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Network.dataReceived",
        params: { dataLength: 100 },
      },
    });
    connection.sendEvent({
      type: "cdpEvent",
      data: { tabId: 1, method: "Network.resourceChangedPriority", params: {} },
    });
    connection.sendEvent({
      type: "cdpEvent",
      data: { tabId: 1, method: "Log.entryAdded", params: {} },
    });
    connection.sendEvent({
      type: "cdpEvent",
      data: { tabId: 1, method: "Runtime.consoleAPICalled", params: {} },
    });
    // Structural / ack-required events (including Page.screencastFrame) must NOT be shed
    connection.sendEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Page.screencastFrame",
        params: { sessionId: 1 },
      },
    });
    connection.sendEvent({
      type: "cdpEvent",
      data: { tabId: 1, method: "Page.loadEventFired", params: {} },
    });
    connection.sendEvent({
      type: "detached",
      data: { tabId: 1, reason: "target_closed" },
    });

    const sentEvents = ws
      .messages("event")
      .map((m) =>
        m.event.type === "cdpEvent" ? m.event.data.method : m.event.type,
      );
    expect(sentEvents).toEqual([
      "Page.screencastFrame",
      "Page.loadEventFired",
      "detached",
    ]);
    expect(diagnostics).toContain("ws_backpressure_drop");
    connection.stop();
  });

  it("detaches a silenced socket immediately even if close() hangs in CLOSING, and skips legacy 9009 polling on healthy watchdog ticks", async () => {
    const { connection, ws, fetch, options } = await connectAndWelcome();
    await vi.waitFor(() => expect(options.onWelcome).toHaveBeenCalled());
    const legacyCallsAfterConnect = fetch.calls.filter(
      (c) => c.mode === "no-cors",
    ).length;

    // Healthy watchdog ticks do NOT keep probing legacy port 9009
    connection.watchdog();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch.calls.filter((c) => c.mode === "no-cors").length).toBe(
      legacyCallsAfterConnect,
    );

    // Simulate a stuck half-open socket whose close() does not fire a close event
    ws.close = () => {
      ws.readyState = FakeWebSocket.CLOSING;
    };

    await vi.advanceTimersByTimeAsync(RELAY_APP_SILENCE_TIMEOUT_MS + 10);
    expect(connection.isWelcomed).toBe(false);
    expect(options.onDisconnect).toHaveBeenCalledWith("silence-timeout");

    // Reconnection is not blocked by the stuck CLOSING socket
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
    connection.stop();
  });
});
