import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import {
  CHROME_WEB_STORE_EXTENSION_ID,
  RELAY_PORTS,
  RELAY_PROTOCOL_VERSION,
} from "@browsermcp/protocol";

import {
  CLIENT_PROTOCOL_VERSION,
  type ClientHello,
  type DaemonWelcome,
  type ExtendedClientToDaemonMethods,
  type SessionInfo,
} from "@/contracts";
import {
  type Daemon,
  DaemonAlreadyRunningError,
  startDaemon,
} from "@/daemon/daemon";
import { readDefaultInstance } from "@/daemon/default-instance";
import { generateIdentity, loadIdentity } from "@/daemon/identity";
import {
  cleanupStaleStartingFiles,
  fetchStatus,
  readDaemonInfo,
  writeDaemonInfo,
} from "@/daemon/info";
import {
  daemonInfoPath,
  daemonLogPath,
  daemonStartingPath,
  defaultInstancePath,
  devExtensionIdsPath,
  identityPath,
  legacyDefaultDaemonInfoPath,
} from "@/daemon/paths";
import { installDaemonProcessGuards } from "@/daemon/run";
import { createStubEngine } from "@/testing/stub-engine";

let home: string;
const daemons: Daemon[] = [];
const servers: net.Server[] = [];

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "browsermcp-home-"));
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) {
    await daemon.stop("test over");
  }
  for (const server of servers.splice(0)) {
    server.close();
  }
  rmSync(home, { recursive: true, force: true });
});

/** A free port, by binding port 0 and letting it go. Never one of 9009–9012 */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  if (port >= 9009 && port <= 9012) {
    return await freePort();
  }
  return port;
}

/** Another program holding a port */
async function holdPort(): Promise<number> {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return (server.address() as net.AddressInfo).port;
}

async function start(options: Partial<Parameters<typeof startDaemon>[0]> = {}) {
  const daemon = await startDaemon({
    home,
    version: "2.0.0",
    createEngine: createStubEngine,
    log: () => {},
    ...options,
  });
  daemons.push(daemon);
  return daemon;
}

function openSession(
  port: number,
  token: string,
  options: {
    client?: string;
    extensionIds?: string[];
    session?: ClientHello["session"];
  } = {},
) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/client?token=${token}`);
  return new Promise<{ ws: WebSocket; welcome: DaemonWelcome }>(
    (resolve, reject) => {
      ws.once("error", reject);
      ws.once("open", () => {
        const hello: ClientHello = {
          type: "hello",
          protocol: CLIENT_PROTOCOL_VERSION,
          version: "2.0.0",
          client: { name: options.client ?? "claude-code" },
          capabilities: [],
          pid: process.pid,
          extensionIds: options.extensionIds,
          ...(options.session ? { session: options.session } : {}),
        };
        ws.send(JSON.stringify(hello));
      });
      ws.once("message", (data) =>
        resolve({ ws, welcome: JSON.parse(data.toString()) as DaemonWelcome }),
      );
    },
  );
}

let rpcId = 1;
function callRpc<M extends keyof ExtendedClientToDaemonMethods & string>(
  ws: WebSocket,
  method: M,
  params: ExtendedClientToDaemonMethods[M]["params"],
): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
  const id = rpcId++;
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      const msg = JSON.parse(data.toString()) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (msg.id !== id) return;
      ws.off("message", onMessage);
      if (msg.error) {
        reject(new Error(msg.error.message));
      } else {
        resolve(msg.result as ExtendedClientToDaemonMethods[M]["result"]);
      }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

describe("startDaemon", () => {
  it("uses multi-port fallback [9010, 9011, 9012] and never uses 0.1.x's port 9009", () => {
    expect(RELAY_PORTS).toEqual([9010, 9011, 9012]);
    expect(RELAY_PORTS).not.toContain(9009);
  });

  it("maps default port and explicit port 9010 to the same daemon.json / starting / log paths", () => {
    expect(daemonInfoPath(home)).toBe(path.join(home, "daemon.json"));
    expect(daemonInfoPath(home, 9010)).toBe(path.join(home, "daemon.json"));
    expect(daemonInfoPath(home, 9011)).toBe(
      path.join(home, "daemon-9011.json"),
    );
    expect(daemonStartingPath(home)).toBe(
      path.join(home, "daemon.starting.json"),
    );
    expect(daemonStartingPath(home, 9010)).toBe(
      path.join(home, "daemon.starting.json"),
    );
    expect(daemonStartingPath(home, 9011)).toBe(
      path.join(home, "daemon-9011.starting.json"),
    );
    expect(daemonLogPath(home)).toBe(path.join(home, "daemon.log"));
    expect(daemonLogPath(home, 9010)).toBe(path.join(home, "daemon.log"));
    expect(daemonLogPath(home, 9011)).toBe(path.join(home, "daemon-9011.log"));
  });

  it("cleans up zombie daemon*.starting.json files with dead PIDs on startup while keeping live ones", async () => {
    const deadStarting = path.join(home, "daemon-9010.starting.json");
    const liveStarting = path.join(home, "daemon-9011.starting.json");
    writeFileSync(
      deadStarting,
      JSON.stringify({ version: "2.5.0", pid: 999_999_991, at: Date.now() }),
    );
    writeFileSync(
      liveStarting,
      JSON.stringify({ version: "2.7.0", pid: process.pid, at: Date.now() }),
    );

    const port = await freePort();
    await start({ port });
    expect(existsSync(deadStarting)).toBe(false);
    expect(existsSync(liveStarting)).toBe(true);
    expect(cleanupStaleStartingFiles(home)).toEqual([]);
  });

  it("self-heals daemon info when reusing a same/newer daemon and gracefully drains an older daemon on the same port", async () => {
    const port = await freePort();
    // 1. Start a daemon on a default-style slot (`ports: [port]`, writing `daemon.json`), then start with `--port <port>` (whose infoFile is `daemon-<port>.json`): same version reuses and self-heals `daemon-<port>.json`
    const first = await start({ ports: [port], version: "2.7.0" });
    expect(readDaemonInfo(daemonInfoPath(home))?.port).toBe(port);
    expect(readDaemonInfo(daemonInfoPath(home, port))).toBeNull();

    await expect(
      startDaemon({
        home,
        port,
        version: "2.7.0",
        createEngine: createStubEngine,
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
    expect(readDaemonInfo(daemonInfoPath(home, port))).toMatchObject({
      port,
      pid: process.pid,
      version: "2.7.0",
    });

    // 2. Starting a newer version (`2.8.0`) on the same port drains the older daemon via /shutdown and takes over
    const newer = await start({ port, version: "2.8.0" });
    expect(newer.port).toBe(port);
    await first.stopped;
    expect((await fetchStatus(port))?.version).toBe("2.8.0");
    expect(readDaemonInfo(daemonInfoPath(home, port))?.version).toBe("2.8.0");
    expect(legacyDefaultDaemonInfoPath(home)).toBe(
      path.join(home, "daemon-9010.json"),
    );
  });

  it("enters draining state on POST /shutdown: rejects new /client connections and new calls while finishing in-flight calls", async () => {
    const port = await freePort();
    const daemon = await start({ port });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;
    const { ws } = await openSession(port, token);

    const inFlight = callRpc(ws, "tools/call", {
      name: "browser",
      arguments: { commands: "sleep 300" },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const shutdownPromise = fetch(
      `http://127.0.0.1:${port}/shutdown?token=${encodeURIComponent(token)}`,
      { method: "POST" },
    );
    await new Promise((resolve) => setTimeout(resolve, 40));

    // New /client upgrades are rejected with 503 while draining
    const newClientStatus = await new Promise<number>((resolve) => {
      const next = new WebSocket(
        `ws://127.0.0.1:${port}/client?token=${token}`,
      );
      next.once("unexpected-response", (_req, res) =>
        resolve(res.statusCode ?? 0),
      );
      next.once("open", () => {
        next.terminate();
        resolve(101);
      });
      next.once("error", () => {});
    });
    expect(newClientStatus).toBe(503);

    // New tools/call on the existing socket is rejected while draining
    await expect(
      callRpc(ws, "tools/call", {
        name: "browser",
        arguments: { commands: "echo late" },
      }),
    ).rejects.toThrow(/shutting down/i);

    // The in-flight call finishes cleanly before shutdown completes
    const result = await inFlight;
    expect((result.content[0] as { text: string }).text).toBe("slept");
    expect((await shutdownPromise).status).toBe(200);
    expect(await daemon.stopped).toContain("replaced");
    daemons.length = 0;
    ws.close();
  });

  it("counts and logs unhandledRejections via installDaemonProcessGuards without crashing", () => {
    const logs: string[] = [];
    const guards = installDaemonProcessGuards((...args) =>
      logs.push(args.map(String).join(" ")),
    );
    try {
      const dummyPromise = Promise.resolve();
      process.emit("unhandledRejection", new Error("boom"), dummyPromise);
      expect(guards.getUnhandledRejectionCount()).toBe(1);
      expect(
        logs.some((line) => line.includes("Unhandled rejection (#1)")),
      ).toBe(true);
    } finally {
      guards.dispose();
    }
  });

  it("waits via whenReady on instance/list, instance/use, and session/new (and supports noWait on instance/list)", async () => {
    const port = await freePort();
    await start({ port, reconnectGraceMs: 2000 });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;
    const ctrl = await openSession(port, token, {
      client: "cli",
      session: { kind: "cli", persistent: false },
    });

    // `noWait: true` returns immediately even during cold-start grace
    const noWaitStart = Date.now();
    const fast = await callRpc(ctrl.ws, "instance/list", {
      noWait: true,
    } as unknown as Record<string, never>);
    expect(fast.instances).toEqual([]);
    expect(Date.now() - noWaitStart).toBeLessThan(500);

    // Connect a mock extension 150ms later; `instance/list` and `instance/use` wait transparently instead of returning empty / throwing
    let extWs: WebSocket | undefined;
    setTimeout(() => {
      extWs = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
        origin: `chrome-extension://${CHROME_WEB_STORE_EXTENSION_ID}`,
      });
      extWs.once("open", () => {
        extWs!.send(
          JSON.stringify({
            type: "hello",
            protocol: RELAY_PROTOCOL_VERSION,
            extensionVersion: "2.7.0",
            browser: { name: "Chrome", version: "146", userAgent: "Chrome" },
            instanceId: "instance-late01",
            capabilities: [],
            challenge: Buffer.alloc(32, 3).toString("base64"),
            state: { tabs: [], paused: false, pairing: "pending" },
          }),
        );
      });
      extWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        if (msg.type === "welcome") {
          extWs!.send(
            JSON.stringify({
              type: "event",
              event: {
                type: "state",
                data: {
                  tabs: [],
                  paused: false,
                  pairing: "paired",
                  label: "Late Chrome",
                },
              },
            }),
          );
        }
      });
    }, 150);

    try {
      const listed = await callRpc(ctrl.ws, "instance/list", {});
      expect(listed.instances).toHaveLength(1);
      expect(listed.instances[0]).toMatchObject({
        instanceId: "instance-late01",
        label: "Late Chrome",
        usable: true,
      });

      const created = await callRpc(ctrl.ws, "session/new", {
        instanceId: "Late Chrome",
        mode: "auto",
      });
      expect(created.mode).toBe("auto");
      expect(created.instanceId).toBe("instance-late01");

      const bound = await callRpc(ctrl.ws, "instance/use", {
        sessionId: created.id,
        instance: "instance-late01",
      });
      expect(bound.instance.instanceId).toBe("instance-late01");
    } finally {
      extWs?.close();
      ctrl.ws.close();
    }
  });

  it("persists global default via instance/default, inherits in session/new, and isolates session-scoped instance/use", async () => {
    const port = await freePort();
    await start({ port, reconnectGraceMs: 500 });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;

    const connectExt = (instanceId: string, label: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
          origin: `chrome-extension://${CHROME_WEB_STORE_EXTENSION_ID}`,
        });
        ws.once("error", reject);
        ws.once("open", () => {
          ws.send(
            JSON.stringify({
              type: "hello",
              protocol: RELAY_PROTOCOL_VERSION,
              extensionVersion: "2.7.0",
              browser: { name: "Chrome", version: "146", userAgent: label },
              instanceId,
              capabilities: ["defaultInstance"],
              challenge: Buffer.alloc(32, 4).toString("base64"),
              state: { tabs: [], paused: false, pairing: "pending" },
            }),
          );
        });
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as { type: string };
          if (msg.type === "welcome") {
            ws.send(
              JSON.stringify({
                type: "event",
                event: {
                  type: "state",
                  data: {
                    tabs: [],
                    paused: false,
                    pairing: "paired",
                    label,
                  },
                },
              }),
            );
            resolve(ws);
          }
        });
      });

    const extA = await connectExt("instance-alpha1", "Alpha");
    const extB = await connectExt("instance-beta02", "Beta");
    await new Promise((r) => setTimeout(r, 60));

    const ctrl = await openSession(port, token, {
      client: "cli",
      session: { kind: "cli", persistent: false },
    });
    try {
      const setRes = await callRpc(ctrl.ws, "instance/default", {
        action: "set",
        instance: "Alpha",
        updatedBy: "cli",
      });
      expect(setRes.defaultInstance).toMatchObject({
        instanceId: "instance-alpha1",
        browserName: "Alpha",
        online: true,
        updatedBy: "cli",
      });

      const defFile = defaultInstancePath(home);
      expect(readDefaultInstance(defFile)?.instanceId).toBe("instance-alpha1");
      if (process.platform !== "win32") {
        expect(statSync(defFile).mode & 0o777).toBe(0o600);
      }

      const listed = await callRpc(ctrl.ws, "instance/list", {});
      expect(listed.defaultInstance?.instanceId).toBe("instance-alpha1");

      // session/new without instanceId inherits the persisted global default
      const s1 = await callRpc(ctrl.ws, "session/new", { clientName: "cli" });
      expect(s1.instanceId).toBe("instance-alpha1");
      expect(s1.instanceLabel).toBe("Alpha");
      expect(s1.instanceSource).toBe("default");

      // instance/use binds only s1 to Beta and must NEVER mutate default-instance.json
      const used = await callRpc(ctrl.ws, "instance/use", {
        sessionId: s1.id,
        instance: "Beta",
      });
      expect(used.instance.instanceId).toBe("instance-beta02");
      expect(used.source).toBe("session");
      expect(readDefaultInstance(defFile)?.instanceId).toBe("instance-alpha1");

      // Next new session still inherits Alpha (global default unchanged)
      const s2 = await callRpc(ctrl.ws, "session/new", { clientName: "cli" });
      expect(s2.instanceId).toBe("instance-alpha1");
      expect(s2.instanceSource).toBe("default");

      // Clearing global default removes the pinned instanceId
      const cleared = await callRpc(ctrl.ws, "instance/default", {
        action: "clear",
        updatedBy: "cli",
      });
      expect(cleared.defaultInstance.instanceId).toBeNull();
      expect(readDefaultInstance(defFile)?.instanceId).toBeNull();

      // Offline global default: session/new without instanceId must NOT pin browserChosen/session source;
      // command/run reports source="fallback" while default is offline, then returns to "default" once back online.
      await callRpc(ctrl.ws, "instance/default", {
        action: "set",
        instance: "Beta",
        updatedBy: "cli",
      });
      extB.close();
      await new Promise((r) => setTimeout(r, 80));

      const sFallback = await callRpc(ctrl.ws, "session/new", {
        clientName: "cli",
      });
      expect(sFallback.instanceId).toBe("instance-alpha1");
      expect(sFallback.instanceSource).toBe("fallback");

      const sFallbackInfo = await callRpc(ctrl.ws, "session/info", {
        sessionId: sFallback.id,
      });
      expect(sFallbackInfo.instanceId).toBeUndefined();

      const fallbackRun = await callRpc(ctrl.ws, "command/run", {
        sessionId: sFallback.id,
        commands: { kind: "argv", argv: ["echo", "hi"] },
      });
      expect(fallbackRun.instanceId).toBe("instance-alpha1");
      expect(fallbackRun.instanceLabel).toBe("Alpha");
      expect(fallbackRun.instanceSource).toBe("fallback");

      // Reconnect Beta -> unbound session naturally switches back to global default ("default")
      const extBReconnected = await connectExt("instance-beta02", "Beta");
      await new Promise((r) => setTimeout(r, 60));
      try {
        const recoveredRun = await callRpc(ctrl.ws, "command/run", {
          sessionId: sFallback.id,
          commands: { kind: "argv", argv: ["echo", "back"] },
        });
        expect(recoveredRun.instanceId).toBe("instance-beta02");
        expect(recoveredRun.instanceLabel).toBe("Beta");
        expect(recoveredRun.instanceSource).toBe("default");
      } finally {
        extBReconnected.close();
      }
    } finally {
      extA.close();
      extB.close();
      ctrl.ws.close();
    }
  });

  it("writes daemon.json (0600, in a 0700 directory) and a lasting identity", async () => {
    const port = await freePort();
    const daemon = await start({ port });
    const info = readDaemonInfo(daemonInfoPath(home, port));
    expect(info).toMatchObject({ port, pid: process.pid, version: "2.0.0" });
    expect(info!.token.length).toBeGreaterThan(20);
    if (process.platform !== "win32") {
      expect(statSync(home).mode & 0o777).toBe(0o700);
      expect(statSync(daemonInfoPath(home, port)).mode & 0o777).toBe(0o600);
      expect(statSync(identityPath(home)).mode & 0o777).toBe(0o600);
    }
    expect(await fetchStatus(port)).toMatchObject({
      product: "browsermcp",
      version: "2.0.0",
    });
    const identity = statSync(identityPath(home)).mtimeMs;

    await daemon.stop("restart");
    daemons.length = 0;
    expect(readDaemonInfo(daemonInfoPath(home, port))).toBeNull();
    await start({ port });
    // The key survives restarts, so the extension's pairing does too
    expect(statSync(identityPath(home)).mtimeMs).toBe(identity);
  });

  it("skips ports other programs hold, without touching them", async () => {
    const held = await holdPort();
    const free = await freePort();
    const daemon = await start({ ports: [held, free] });
    expect(daemon.port).toBe(free);
    // The other program still answers
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(held, "127.0.0.1", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", reject);
    });
  });

  it("fails when every port is held", async () => {
    const held = await holdPort();
    await expect(start({ ports: [held] })).rejects.toThrow(
      /held by other programs/,
    );
  });

  it("gives way to a daemon already on the port", async () => {
    const port = await freePort();
    await start({ port });
    await expect(
      startDaemon({
        home,
        port,
        version: "2.0.0",
        createEngine: createStubEngine,
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(DaemonAlreadyRunningError);
  });

  it("takes another home's daemon for another program", async () => {
    const port = await freePort();
    await start({ port });
    const otherHome = mkdtempSync(path.join(tmpdir(), "browsermcp-home-"));
    await expect(
      startDaemon({
        home: otherHome,
        port,
        version: "2.0.0",
        createEngine: createStubEngine,
        log: () => {},
      }),
    ).rejects.toThrow(/held by other programs/);
    rmSync(otherHome, { recursive: true, force: true });
  });

  it("skips a program that answers /status as Browser MCP but isn't the daemon in daemon.json", async () => {
    const impostor = http.createServer((request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          product: "browsermcp",
          version: "2.0.0",
          protocol: 1,
          minProtocol: 1,
          pid: process.pid,
        }),
      );
    });
    await new Promise<void>((resolve) =>
      impostor.listen(0, "127.0.0.1", resolve),
    );
    servers.push(impostor as unknown as net.Server);
    const held = (impostor.address() as net.AddressInfo).port;
    const free = await freePort();
    // Even naming the impostor's port and pid, daemon.json's token must open /client
    writeDaemonInfo(daemonInfoPath(home), {
      port: held,
      pid: process.pid,
      version: "2.0.0",
      token: "stale",
    });
    const daemon = await start({ ports: [held, free] });
    expect(daemon.port).toBe(free);
    expect(readDaemonInfo(daemonInfoPath(home))?.port).toBe(free);
  });

  it("answers a tools/call that runs too long with an error", async () => {
    const port = await freePort();
    await start({ port, toolCallTimeoutMs: 200 });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;
    const { ws } = await openSession(port, token);
    await expect(
      callRpc(ws, "tools/call", {
        name: "browser",
        arguments: { commands: "sleep 2000" },
      }),
    ).rejects.toThrow(/didn't finish within/);
    ws.close();
  });

  it("opens a task-N session per thin process and exits once idle", async () => {
    const port = await freePort();
    const daemon = await start({ port, idleExitMs: 300 });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;
    const engine = daemon.engine as ReturnType<typeof createStubEngine> & {
      sessions: Map<string, SessionInfo>;
    };
    const first = await openSession(port, token);
    const second = await openSession(port, token, { client: "cursor-vscode" });
    expect(first.welcome.protocol).toBe(CLIENT_PROTOCOL_VERSION);
    expect(first.welcome.sessionId).toBe("task-1");
    expect(second.welcome.sessionId).toBe("task-2");
    expect(
      [...engine.sessions.values()].map((session) => session.group),
    ).toEqual([
      { id: "task-1", name: "task-1", clientName: "Claude Code" },
      { id: "task-2", name: "task-2", clientName: "Cursor" },
    ]);
    // Not idle while sessions remain
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await fetchStatus(port)).not.toBeNull();

    first.ws.close();
    second.ws.close();
    expect(await daemon.stopped).toBe("idle");
    daemons.length = 0;
    expect(engine.sessions.size).toBe(0);
    expect(await fetchStatus(port)).toBeNull();
    expect(readDaemonInfo(daemonInfoPath(home, port))).toBeNull();
  });

  it("keeps persistent CLI sessions alive across client disconnects until session/close", async () => {
    const port = await freePort();
    const daemon = await start({ port, idleExitMs: 250 });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;

    // 1. Short-lived CLI invocation binds explicit persistent session
    const cli1 = await openSession(port, token, {
      client: "cli",
      session: {
        id: "task-1",
        kind: "cli",
        persistent: true,
        instanceId: "instance-abc123",
      },
    });
    expect(cli1.welcome).toMatchObject({
      protocol: CLIENT_PROTOCOL_VERSION,
      sessionId: "task-1",
      instanceId: "instance-abc123",
    });
    const run1 = await callRpc(cli1.ws, "command/run", {
      commands: { kind: "argv", argv: ["echo", "hello"] },
    });
    expect(run1).toMatchObject({
      ok: true,
      sessionId: "task-1",
      steps: [{ step: 1, command: "echo hello", ok: true, output: "hello" }],
    });
    cli1.ws.close();

    // Daemon must stay alive even past idleExitMs while persistent session is active
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(await fetchStatus(port)).not.toBeNull();
    expect(daemon.engine.activeSessionCount()).toBe(1);

    // 2. Reconnect on a new CLI socket reusing the same session and verify reverse IO rebinds
    const cli2 = await openSession(port, token, {
      client: "cli",
      session: { id: "task-1", kind: "cli", persistent: true },
    });
    const readRequests: string[] = [];
    cli2.ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        id?: number;
        method?: string;
        params?: { path: string };
      };
      if (msg.method === "readFile" && msg.id !== undefined) {
        readRequests.push(msg.params!.path);
        cli2.ws.send(
          JSON.stringify({
            id: msg.id,
            result: {
              name: "note.txt",
              mimeType: "text/plain",
              base64: Buffer.from("rebound").toString("base64"),
            },
          }),
        );
      }
    });
    const run2 = await callRpc(cli2.ws, "command/run", {
      commands: { kind: "argv", argv: ["read", "note.txt"] },
    });
    expect(readRequests).toEqual(["note.txt"]);
    expect(run2.steps[0]?.output).toBe("note.txt text/plain rebound");

    // 3. Close session via RPC -> daemon exits once idle
    const closed = await callRpc(cli2.ws, "session/close", {
      sessionId: "task-1",
    });
    expect(closed).toEqual({
      closed: ["task-1"],
      closedTabs: 0,
      ungroupedTabs: 0,
    });
    expect(daemon.engine.activeSessionCount()).toBe(0);
    cli2.ws.close();
    expect(await daemon.stopped).toBe("idle");
    daemons.length = 0;
  });

  it("supports control-only CLI connections and session/instance RPCs without creating phantom sessions", async () => {
    const port = await freePort();
    const daemon = await start({
      port,
      idleExitMs: 250,
      reconnectGraceMs: 100,
    });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;

    const ctrl = await openSession(port, token, {
      client: "cli",
      session: { kind: "cli", persistent: false },
    });
    expect(ctrl.welcome.sessionId).toBe("");
    expect(daemon.engine.activeSessionCount()).toBe(0);

    const created = await callRpc(ctrl.ws, "session/new", {
      clientName: "Agent A",
    });
    expect(created.id).toBe("task-1");
    expect(created.persistent).toBe(true);

    const listed = await callRpc(ctrl.ws, "session/list", {});
    expect(listed.sessions.map((s) => s.id)).toEqual(["task-1"]);

    const info = await callRpc(ctrl.ws, "session/info", {
      sessionId: "task-1",
    });
    expect(info.id).toBe("task-1");

    const instances = await callRpc(ctrl.ws, "instance/list", {});
    expect(instances.instances).toEqual([]);

    const closed = await callRpc(ctrl.ws, "session/close", { all: true });
    expect(closed.closed).toEqual(["task-1"]);
    ctrl.ws.close();
    expect(await daemon.stopped).toBe("idle");
    daemons.length = 0;
  });

  it("isolates per-call SessionIO when two concurrent clients share a persistent session", async () => {
    const port = await freePort();
    await start({ port });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;

    const cliA = await openSession(port, token, {
      client: "cli-a",
      session: { id: "shared-task", kind: "cli", persistent: true },
    });
    const cliB = await openSession(port, token, {
      client: "cli-b",
      session: { id: "shared-task", kind: "cli", persistent: true },
    });

    const writesA: string[] = [];
    const writesB: string[] = [];
    const attachWriter = (ws: WebSocket, bucket: string[]) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          id?: number;
          method?: string;
          params?: { path: string };
        };
        if (msg.method === "writeFile" && msg.id !== undefined) {
          bucket.push(msg.params!.path);
          ws.send(
            JSON.stringify({ id: msg.id, result: { path: msg.params!.path } }),
          );
        }
      });
    };
    attachWriter(cliA.ws, writesA);
    attachWriter(cliB.ws, writesB);

    // Client A runs sleep + write while Client B runs a fast command and closes its socket immediately
    const runAPromise = callRpc(cliA.ws, "command/run", {
      sessionId: "shared-task",
      commands: { kind: "lines", input: ["sleep 120", "write a.txt hello"] },
    });
    const runB = await callRpc(cliB.ws, "command/run", {
      sessionId: "shared-task",
      commands: { kind: "argv", argv: ["echo", "fast"] },
    });
    expect(runB.ok).toBe(true);
    cliB.ws.close();

    const runA = await runAPromise;
    expect(runA.ok).toBe(true);
    expect(writesA).toEqual(["a.txt"]);
    expect(writesB).toEqual([]);
    cliA.ws.close();
  });

  it("aborts in-flight command/run via AbortSignal when the client socket disconnects", async () => {
    const port = await freePort();
    const daemon = await start({ port });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;

    const cli = await openSession(port, token, {
      client: "cli-cancel",
      session: { id: "cancel-task", kind: "cli", persistent: true },
    });
    // Start a long sleep, then disconnect client abruptly
    cli.ws.send(
      JSON.stringify({
        id: 1,
        method: "command/run",
        params: {
          sessionId: "cancel-task",
          commands: { kind: "argv", argv: ["sleep", "10000"] },
        },
      }),
    );
    await vi.waitUntil(() => daemon.engine.busy(), { timeout: 2000 });
    cli.ws.terminate();
    // Engine busy flag should clear promptly because AbortSignal cancelled the sleep
    await vi.waitUntil(() => !daemon.engine.busy(), { timeout: 2000 });
    expect(daemon.engine.busy()).toBe(false);
  });
});

describe("extension IDs from sessions", () => {
  const dev = "a".repeat(32);

  /** Whether `/extension` upgrades for an extension with this ID (a refused upgrade errors with 403) */
  function connectsAs(port: number, id: string): Promise<boolean> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
        origin: `chrome-extension://${id}`,
      });
      ws.once("open", () => {
        ws.terminate();
        resolve(true);
      });
      ws.once("unexpected-response", () => resolve(false));
      ws.once("error", () => resolve(false));
    });
  }

  it("allows the IDs a session's hello carries, without a restart", async () => {
    const port = await freePort();
    await start({ port, extensionIds: [] });
    const { token } = readDaemonInfo(daemonInfoPath(home, port))!;
    expect(await connectsAs(port, dev)).toBe(false);

    const { ws: session } = await openSession(port, token, {
      client: "claude-code",
      extensionIds: [dev, "not-an-id"],
    });
    expect(await connectsAs(port, dev)).toBe(true);
    expect(await connectsAs(port, "b".repeat(32))).toBe(false);
    session.close();
  });

  it("allows the IDs in the dev-extension-ids file as they connect, without a restart", async () => {
    const port = await freePort();
    await start({ port, extensionIds: [] });
    expect(await connectsAs(port, dev)).toBe(false);

    writeFileSync(
      devExtensionIdsPath(home),
      `# a worktree's build\n${dev}\nnot-an-id\n`,
    );
    expect(await connectsAs(port, dev)).toBe(true);
    expect(await connectsAs(port, "b".repeat(32))).toBe(false);
  });
});

describe("loadIdentity", () => {
  it("keeps the key, replaces an unreadable file, and leaves no temp files", () => {
    const first = loadIdentity(home);
    expect(loadIdentity(home).publicKey).toBe(first.publicKey);

    writeFileSync(identityPath(home), "{");
    const replaced = loadIdentity(home);
    expect(replaced.publicKey).not.toBe(first.publicKey);
    expect(loadIdentity(home).publicKey).toBe(replaced.publicKey);
    expect(readdirSync(home)).toEqual(["identity.json"]);
  });

  it("uses the key another daemon wrote first", () => {
    const winner = generateIdentity();
    writeFileSync(identityPath(home), JSON.stringify(winner));
    expect(loadIdentity(home).publicKey).toBe(winner.publicKey);
  });
});
