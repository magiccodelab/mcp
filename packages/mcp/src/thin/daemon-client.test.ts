import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";

import { fetchStatus, readDaemonInfo, writeDaemonInfo } from "@/daemon/info";
import {
  daemonInfoPath,
  daemonLogPath,
  daemonStartingPath,
} from "@/daemon/paths";
import { DaemonClient } from "@/thin/daemon-client";
import { createFileAccess } from "@/thin/files";
import { RpcPeer } from "@/utils/rpc";

// Starts real daemon processes (the stub daemon from `global-setup.ts`) on a random port, with a temp BROWSER_MCP_HOME
let home: string;
let port: number;
const clients: DaemonClient[] = [];
/** PIDs of the daemons these tests started, to stop them afterwards */
const pids = new Set<number>();

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "browsermcp-home-"));
  port = await freePort();
});

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.close();
  }
  const info = readDaemonInfo(daemonInfoPath(home, port));
  if (info) {
    pids.add(info.pid);
  }
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      // Already gone
    }
  }
  pids.clear();
  // Daemons that lost the race to start may still be writing their log
  rmSync(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port >= 9009 && port <= 9012 ? await freePort() : port;
}

function client({
  version = "2.0.0",
  name = "claude-code",
  idleMs,
  session,
}: {
  version?: string;
  name?: string;
  idleMs?: number;
  session?: {
    id?: string;
    kind: "mcp" | "cli";
    persistent?: boolean;
    instanceId?: string;
  };
} = {}) {
  const daemonClient = new DaemonClient({
    home,
    port,
    version,
    daemonCommand: [
      process.execPath,
      inject("stubDaemon"),
      `--test-version=${version}`,
      ...(idleMs ? [`--test-idle-ms=${idleMs}`] : []),
    ],
    client: () => ({ name }),
    capabilities: ["cdp"],
    session,
    files: createFileAccess(async () => [home]),
    log: () => {},
  });
  clients.push(daemonClient);
  return daemonClient;
}

async function run(daemonClient: DaemonClient, commands: string) {
  const result = (await daemonClient.call("tools/call", {
    name: "browser",
    arguments: { commands },
  })) as CallToolResult;
  const text = (result.content[0] as { text: string }).text;
  if (result.isError) {
    throw new Error(text);
  }
  return text;
}

function isRunning(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function daemonPid(daemonClient: DaemonClient) {
  const pid = Number(await run(daemonClient, "pid"));
  pids.add(pid);
  return pid;
}

describe("DaemonClient", () => {
  it("starts the daemon on demand and forwards tools/list and tools/call", async () => {
    expect(readDaemonInfo(daemonInfoPath(home, port))).toBeNull();
    const thin = client();
    const { tools } = await thin.toolsList();
    expect(tools.map((tool) => tool.name)).toEqual(["browser"]);
    expect(await run(thin, "echo hello")).toBe("hello");
    expect(await run(thin, "app")).toBe("task-1 Claude Code");
    expect(await run(thin, "caps")).toBe("cdp");
    const pid = await daemonPid(thin);
    expect(pid).not.toBe(process.pid);
    expect(readDaemonInfo(daemonInfoPath(home, port))?.pid).toBe(pid);
  });

  it("shares one daemon when two thin processes start at once", async () => {
    const [first, second] = [client(), client({ name: "cursor-vscode" })];
    const [a, b] = await Promise.all([daemonPid(first), daemonPid(second)]);
    expect(a).toBe(b);
    const firstApp = await run(first, "app");
    const secondApp = await run(second, "app");
    expect(firstApp).toMatch(/^task-[12] Claude Code$/);
    expect(secondApp).toMatch(/^task-[12] Cursor$/);
    expect(firstApp.split(" ")[0]).not.toBe(secondApp.split(" ")[0]);
  });

  it("replaces an older daemon once its calls finish; an older thin process uses the newer daemon", async () => {
    const old = client({ version: "2.0.0" });
    const oldPid = await daemonPid(old);
    const slow = run(old, "sleep 800");

    const newer = client({ version: "2.1.0" });
    const newPid = await daemonPid(newer);
    expect(newPid).not.toBe(oldPid);
    // The call in flight finished before the old daemon exited
    expect(await slow).toBe("slept");
    expect((await fetchStatus(port))?.version).toBe("2.1.0");

    // The old thin process reconnects to the newer daemon rather than replacing it
    expect(await daemonPid(old)).toBe(newPid);
    expect((await fetchStatus(port))?.version).toBe("2.1.0");
  });

  it("starts a new daemon after the daemon exits while idle", async () => {
    const thin = client({ idleMs: 300 });
    const first = await daemonPid(thin);
    thin.close();
    // Waits for the process to exit rather than for /status to stop answering, which a loaded machine's slow answer looks like
    const deadline = Date.now() + 15_000;
    while (isRunning(first) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(isRunning(first)).toBe(false);
    expect(await fetchStatus(port)).toBeNull();
    expect(readDaemonInfo(daemonInfoPath(home, port))).toBeNull();

    const second = await daemonPid(thin);
    expect(second).not.toBe(first);
  });

  it("starts a new daemon on the next call after the daemon is killed mid-session", async () => {
    const thin = client();
    const first = await daemonPid(thin);
    process.kill(first, "SIGKILL");
    // daemon.json still names the dead daemon; the status check finds it gone
    const deadline = Date.now() + 5000;
    while ((await fetchStatus(port, 200)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const second = await daemonPid(thin);
    expect(second).not.toBe(first);
    expect(await run(thin, "echo back")).toBe("back");
  });

  it("waits for a newer daemon that another thin process is starting, rather than starting an older one", async () => {
    // A newer thin process just replaced the daemon and is starting its own
    writeFileSync(
      daemonStartingPath(home, port),
      JSON.stringify({ version: "2.1.0", pid: 1, at: Date.now() }),
    );
    const old = client({ version: "2.0.0" });
    const oldPid = daemonPid(old);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const newer = client({ version: "2.1.0" });
    const newPid = await daemonPid(newer);
    expect(await oldPid).toBe(newPid);
    expect((await fetchStatus(port))?.version).toBe("2.1.0");
    // No 2.0.0 daemon ever started
    const log = readFileSync(daemonLogPath(home, port), "utf8");
    expect(log).toContain("Daemon 2.1.0 listening");
    expect(log).not.toContain("Daemon 2.0.0");
  });

  it("gives up on a daemon that doesn't answer hello, and on calls it doesn't answer", async () => {
    // Answers /status as the daemon in daemon.json, and accepts /client, but `silent` never answers
    let silent = true;
    const server = http.createServer((_, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({
          product: "browsermcp",
          version: "2.0.0",
          protocol: 2,
          minProtocol: 2,
          pid: 4242,
        }),
      );
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) =>
      ws.once("message", () => {
        if (!silent) {
          ws.send(
            JSON.stringify({
              type: "welcome",
              protocol: 2,
              version: "2.0.0",
              sessionId: "task-1",
              instanceId: "instance-abc123",
            }),
          );
        }
      }),
    );
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: 4242,
      version: "2.0.0",
      token: "t",
    });
    try {
      const thin = new DaemonClient({
        home,
        port,
        version: "2.0.0",
        daemonCommand: ["false"],
        client: () => ({ name: "claude-code" }),
        capabilities: [],
        files: createFileAccess(async () => [home]),
        log: () => {},
        welcomeTimeoutMs: 100,
        toolCallTimeoutMs: 200,
      });
      clients.push(thin);
      await expect(thin.call("tools/list", {})).rejects.toThrow(
        "didn't answer hello",
      );
      // Not stuck on the failed attempt
      await expect(thin.call("tools/list", {})).rejects.toThrow(
        "didn't answer hello",
      );

      silent = false;
      await expect(
        thin.call("tools/call", { name: "browser", arguments: {} }),
      ).rejects.toThrow("No answer to tools/call within 0 s");
    } finally {
      wss.close();
      server.closeAllConnections();
      server.close();
      rmSync(daemonInfoPath(home, port), { force: true });
    }
  });

  it("asks the thin process for files, relative to its MCP root", async () => {
    const thin = client();
    expect(await run(thin, "write shot.txt hello")).toBe(
      path.join(home, "shot.txt"),
    );
    expect(await run(thin, "read shot.txt")).toBe("shot.txt text/plain hello");
    expect(await run(thin, `read ${path.join(home, "shot.txt")}`)).toBe(
      "shot.txt text/plain hello",
    );
  });

  it("sends ClientHello.session, stores welcome sessionId/instanceId, and executes generic RPC requests", async () => {
    const cliClient = client({
      session: {
        kind: "cli",
        id: "cli-work",
        persistent: true,
        instanceId: "instance-xyz999",
      },
    });
    await cliClient.connect();
    expect(cliClient.sessionId).toBe("cli-work");
    expect(cliClient.instanceId).toBe("instance-xyz999");

    const runRes = await cliClient.request("command/run", {
      sessionId: "cli-work",
      commands: { kind: "argv", argv: ["echo", "via-rpc"] },
    });
    expect(runRes.ok).toBe(true);
    expect(runRes.steps[0]?.output).toBe("via-rpc");

    const allocated = await cliClient.request("session/new", {
      instanceId: "instance-new123",
      clientName: "cli",
    });
    expect(allocated.id).toBe("task-1");

    const { sessions } = await cliClient.request("session/list", {});
    expect(sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(["cli-work", "task-1"]),
    );

    const closed = await cliClient.request("session/close", {
      sessionId: "cli-work",
    });
    expect(closed.closed).toEqual(["cli-work"]);
  });

  it("replaces a running daemon with same version when its protocol is below RELAY_PROTOCOL_VERSION", async () => {
    let shutdownRequested = false;
    const legacyServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/browsermcp/status")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            product: "browsermcp",
            version: "2.0.0",
            protocol: 1,
            minProtocol: 1,
            pid: 999991,
          }),
        );
        return;
      }
      if (req.url?.startsWith("/shutdown")) {
        shutdownRequested = true;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        rmSync(daemonInfoPath(home, port), { force: true });
        legacyServer.closeAllConnections();
        legacyServer.close();
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      legacyServer.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: 999991,
      version: "2.0.0",
      token: "legacy-token",
    });

    try {
      const upgraded = client({ version: "2.0.0" });
      const newPid = await daemonPid(upgraded);
      expect(shutdownRequested).toBe(true);
      expect(newPid).not.toBe(999991);
      expect((await fetchStatus(port))?.protocol).toBe(2);
    } finally {
      legacyServer.closeAllConnections();
      legacyServer.close();
    }
  });

  it("retries transient ECONNRESET in fetchStatus up to 3 attempts", async () => {
    let attempts = 0;
    const flaky = net.createServer((socket) => {
      attempts++;
      if (attempts === 1) {
        // Trigger ECONNRESET on the first probe
        socket.resetAndDestroy();
        return;
      }
      socket.once("data", () => {
        const body = JSON.stringify({
          product: "browsermcp",
          version: "2.7.0",
          protocol: 2,
          minProtocol: 2,
          pid: 54321,
        });
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    await new Promise<void>((resolve) =>
      flaky.listen(port, "127.0.0.1", resolve),
    );
    try {
      const status = await fetchStatus(port, 2000);
      expect(status).toMatchObject({ version: "2.7.0", pid: 54321 });
      expect(attempts).toBe(2);
    } finally {
      flaky.close();
    }
  });

  it("transparently reconnects and retries once when the daemon connection closes mid-request", async () => {
    let connections = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          product: "browsermcp",
          version: "2.7.0",
          protocol: 2,
          minProtocol: 2,
          pid: process.pid,
        }),
      );
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      const connIndex = ++connections;
      let welcomed = false;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          id?: number;
          method?: string;
        };
        if (!welcomed && msg.type === "hello") {
          welcomed = true;
          ws.send(
            JSON.stringify({
              type: "welcome",
              protocol: 2,
              version: "2.7.0",
              sessionId: "task-1",
            }),
          );
          return;
        }
        if (typeof msg.id === "number") {
          if (connIndex === 1) {
            // Simulate daemon restart / abrupt disconnect mid-request on first connection
            ws.close(4003, "The daemon is exiting");
            return;
          }
          ws.send(
            JSON.stringify({
              id: msg.id,
              result: {
                tools: [{ name: "browser", inputSchema: { type: "object" } }],
              },
            }),
          );
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: process.pid,
      version: "2.7.0",
      token: "t",
    });

    try {
      const thin = new DaemonClient({
        home,
        port,
        version: "2.7.0",
        daemonCommand: ["false"],
        client: () => ({ name: "claude-code" }),
        capabilities: [],
        files: createFileAccess(async () => [home]),
        log: () => {},
      });
      clients.push(thin);
      const { tools } = await thin.toolsList();
      expect(tools.map((t) => t.name)).toEqual(["browser"]);
      expect(connections).toBe(2);
    } finally {
      wss.close();
      server.closeAllConnections();
      server.close();
      rmSync(daemonInfoPath(home, port), { force: true });
    }
  });

  it("ignores zombie daemon.starting.json whose PID is dead instead of stalling 15s", async () => {
    writeFileSync(
      daemonStartingPath(home, port),
      JSON.stringify({ version: "9.9.9", pid: 999_999_992, at: Date.now() }),
    );
    const start = Date.now();
    const thin = client({ version: "2.7.0" });
    const pid = await daemonPid(thin);
    expect(pid).toBeGreaterThan(0);
    expect(Date.now() - start).toBeLessThan(8_000);
  });

  it("keeps RpcPeer connections alive with WS heartbeat and responds to application pings", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const wsPort = (wss.address() as net.AddressInfo).port;
    const pongs: unknown[] = [];
    let serverPeer:
      | RpcPeer<
          Record<string, never>,
          { echo: { params: { text: string }; result: { text: string } } }
        >
      | undefined;
    wss.on("connection", (ws) => {
      serverPeer = new RpcPeer(
        ws,
        {
          echo: async ({ text }) => ({ text }),
        },
        { heartbeatIntervalMs: 60, heartbeatTimeoutMs: 200 },
      );
    });

    const clientWs = new WebSocket(`ws://127.0.0.1:${wsPort}`);
    await new Promise<void>((resolve) => clientWs.once("open", resolve));
    clientWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { type?: string };
      if (msg.type === "pong") {
        pongs.push(msg);
      }
    });
    const clientPeer = new RpcPeer<
      { echo: { params: { text: string }; result: { text: string } } },
      Record<string, never>
    >(clientWs, {}, { heartbeatIntervalMs: 60, heartbeatTimeoutMs: 200 });

    try {
      clientWs.send(JSON.stringify({ type: "ping", ts: 123 }));
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(pongs).toEqual([{ type: "pong", ts: 123 }]);
      expect(await clientPeer.request("echo", { text: "alive" })).toEqual({
        text: "alive",
      });
    } finally {
      clientPeer.close();
      serverPeer?.close();
      wss.close();
    }
  });

  it("does not replay non-idempotent command/run when the daemon closes mid-request", async () => {
    let connections = 0;
    let commandRuns = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          product: "browsermcp",
          version: "2.7.0",
          protocol: 2,
          minProtocol: 2,
          pid: process.pid,
        }),
      );
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      connections++;
      let welcomed = false;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          id?: number;
          method?: string;
        };
        if (!welcomed && msg.type === "hello") {
          welcomed = true;
          ws.send(
            JSON.stringify({
              type: "welcome",
              protocol: 2,
              version: "2.7.0",
              sessionId: "task-1",
            }),
          );
          return;
        }
        if (typeof msg.id === "number" && msg.method === "command/run") {
          commandRuns++;
          ws.close(4003, "The daemon is exiting");
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: process.pid,
      version: "2.7.0",
      token: "t",
    });

    try {
      const thin = new DaemonClient({
        home,
        port,
        version: "2.7.0",
        daemonCommand: ["false"],
        client: () => ({ name: "cli" }),
        capabilities: [],
        files: createFileAccess(async () => [home]),
        log: () => {},
      });
      clients.push(thin);
      await expect(
        thin.request("command/run", {
          sessionId: "task-1",
          commands: { kind: "lines", input: "click #submit" },
        }),
      ).rejects.toThrow(/not retried automatically/i);
      expect(commandRuns).toBe(1);
      expect(connections).toBe(1);
    } finally {
      wss.close();
      server.closeAllConnections();
      server.close();
      rmSync(daemonInfoPath(home, port), { force: true });
    }
  });

  it("formats actionable guidance on 4001 update-server and HTTP 503 draining", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          product: "browsermcp",
          version: "2.7.0",
          protocol: 2,
          minProtocol: 2,
          pid: process.pid,
        }),
      );
    });
    let mode: "update-server" | "draining" = "update-server";
    const wss = new WebSocketServer({
      noServer: true,
    });
    server.on("upgrade", (req, socket, head) => {
      if (mode === "draining") {
        socket.end(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
        );
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.once("message", () => {
          ws.close(4001, "update-server");
        });
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: process.pid,
      version: "2.7.0",
      token: "t",
    });

    try {
      const thin = new DaemonClient({
        home,
        port,
        version: "2.7.0",
        daemonCommand: ["false"],
        client: () => ({ name: "cli" }),
        capabilities: [],
        files: createFileAccess(async () => [home]),
        log: () => {},
      });
      clients.push(thin);

      await expect(thin.connect()).rejects.toThrow(
        /browsermcp daemon restart/i,
      );
      mode = "draining";
      await expect(thin.connect()).rejects.toThrow(/HTTP 503.*daemon restart/i);
    } finally {
      wss.close();
      server.closeAllConnections();
      server.close();
      rmSync(daemonInfoPath(home, port), { force: true });
    }
  });

  it("propagates WS 1009 close code from RpcPeer and surfaces payload-limit error without retrying", async () => {
    let calls = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          product: "browsermcp",
          version: "2.7.0",
          protocol: 2,
          minProtocol: 2,
          pid: process.pid,
        }),
      );
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      let welcomed = false;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          id?: number;
        };
        if (!welcomed && msg.type === "hello") {
          welcomed = true;
          ws.send(
            JSON.stringify({
              type: "welcome",
              protocol: 2,
              version: "2.7.0",
              sessionId: "task-1",
            }),
          );
          return;
        }
        if (typeof msg.id === "number") {
          calls++;
          ws.close(1009, "Message too big");
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: process.pid,
      version: "2.7.0",
      token: "t",
    });

    try {
      const thin = new DaemonClient({
        home,
        port,
        version: "2.7.0",
        daemonCommand: ["false"],
        client: () => ({ name: "cli" }),
        capabilities: [],
        files: createFileAccess(async () => [home]),
        log: () => {},
      });
      clients.push(thin);

      await expect(thin.toolsList()).rejects.toThrow(
        /exceeded the WebSocket message size limit.*1009/i,
      );
      expect(calls).toBe(1);
    } finally {
      wss.close();
      server.closeAllConnections();
      server.close();
      rmSync(daemonInfoPath(home, port), { force: true });
    }
  });

  it("refuses to overwrite daemon.json when an alive daemon PID is recorded on an unreachable loopback port (sandbox protection)", async () => {
    // Spawn a harmless sleeping child process to act as an alive PID whose port is unreachable
    const { spawn } = await import("node:child_process");
    const dummy = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 10000)"],
      {
        stdio: "ignore",
      },
    );
    const unreachablePort = await freePort();
    writeDaemonInfo(daemonInfoPath(home, unreachablePort), {
      port: unreachablePort,
      pid: dummy.pid!,
      version: "2.7.0",
      token: "host-secret-token",
    });
    try {
      const thin = new DaemonClient({
        home,
        port: unreachablePort,
        version: "2.7.0",
        daemonCommand: ["false"],
        client: () => ({ name: "cli" }),
        capabilities: [],
        files: createFileAccess(async () => [home]),
        log: () => {},
      });
      clients.push(thin);

      await expect(thin.connect()).rejects.toThrow(
        /unreachable.*Refusing to overwrite/i,
      );
      // Host daemon.json must remain untouched
      expect(readDaemonInfo(daemonInfoPath(home, unreachablePort))?.token).toBe(
        "host-secret-token",
      );
    } finally {
      dummy.kill();
      rmSync(daemonInfoPath(home, unreachablePort), { force: true });
    }
  });

  it("deduplicates concurrent same-version cold starts via O_EXCL start lock without split-brain", async () => {
    const a = client({ version: "2.7.0" });
    const b = client({ version: "2.7.0" });
    const c = client({ version: "2.7.0" });
    const [pidA, pidB, pidC] = await Promise.all([
      daemonPid(a),
      daemonPid(b),
      daemonPid(c),
    ]);
    expect(pidA).toBe(pidB);
    expect(pidB).toBe(pidC);
  });

  it("retries command/run once when explicitly marked idempotent: true", async () => {
    let calls = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          product: "browsermcp",
          version: "2.7.0",
          protocol: 2,
          minProtocol: 2,
          pid: process.pid,
        }),
      );
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      let welcomed = false;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          id?: number;
        };
        if (!welcomed && msg.type === "hello") {
          welcomed = true;
          ws.send(
            JSON.stringify({
              type: "welcome",
              protocol: 2,
              version: "2.7.0",
              sessionId: "task-1",
            }),
          );
          return;
        }
        if (typeof msg.id === "number") {
          calls++;
          if (calls === 1) {
            ws.close(4003, "The daemon is exiting");
          } else {
            ws.send(
              JSON.stringify({
                id: msg.id,
                result: {
                  ok: true,
                  sessionId: "task-1",
                  steps: [{ step: 1, command: "tab list", ok: true }],
                  exitCode: 0,
                },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: process.pid,
      version: "2.7.0",
      token: "t",
    });

    try {
      const thin = new DaemonClient({
        home,
        port,
        version: "2.7.0",
        daemonCommand: ["false"],
        client: () => ({ name: "cli" }),
        capabilities: [],
        files: createFileAccess(async () => [home]),
        log: () => {},
      });
      clients.push(thin);

      const res = await thin.request("command/run", {
        sessionId: "task-1",
        commands: { kind: "argv", argv: ["tab", "list"] },
        idempotent: true,
      });
      expect(res.ok).toBe(true);
      expect(calls).toBe(2);
    } finally {
      wss.close();
      server.closeAllConnections();
      server.close();
      rmSync(daemonInfoPath(home, port), { force: true });
    }
  });

  it("replaces an older daemon immediately without self-locking for 15s on its own daemon.starting.json", async () => {
    const older = client({ version: "2.0.0" });
    const oldPid = await daemonPid(older);

    const start = Date.now();
    const newer = client({ version: "2.8.0" });
    const newPid = await daemonPid(newer);
    const elapsedMs = Date.now() - start;

    expect(newPid).not.toBe(oldPid);
    expect(elapsedMs).toBeLessThan(8_000);
    expect(existsSync(daemonStartingPath(home, port))).toBe(false);
  });
});
