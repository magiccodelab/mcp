import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";

import { computeCliRpcTimeoutMs, executeCli } from "@/cli/commands";
import { HELP_COMMANDS } from "@/cli/help";
import { COMMANDS } from "@/commands/commands";
import type { ExtendedClientToDaemonMethods } from "@/contracts";
import { readDaemonInfo } from "@/daemon/info";
import { daemonInfoPath } from "@/daemon/paths";
import type { DaemonClientOptions } from "@/thin/daemon-client";

describe("CLI help & concept clarity", () => {
  it("prints concise --help (~35-45 lines) clearly distinguishing Instance vs Session", async () => {
    const res = await executeCli(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
    const lines = res.stdout.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(25);
    expect(lines.length).toBeLessThanOrEqual(45);
    expect(res.stdout).toContain("Concepts:");
    expect(res.stdout).toContain("Instance (--instance <id>)");
    expect(res.stdout).toContain("Session  (--session <id>)");
    expect(res.stdout).toContain("S=$(browsermcp session new)");
    expect(res.stdout).toContain("instance list");
    expect(res.stdout).toContain("instance use");
    expect(res.stdout).toContain("batch --stdin");
    expect(res.stdout).toContain("eval --stdin");
  });

  it("prints concise 3-5 line help for individual commands and compact JSON for help --json", async () => {
    const cmdHelp = await executeCli(["help", "instance"]);
    expect(cmdHelp.exitCode).toBe(0);
    const lines = cmdHelp.stdout.split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.length).toBeLessThanOrEqual(5);
    expect(cmdHelp.stdout).toContain("instance list | instance use");

    const jsonHelp = await executeCli(["help", "--json"]);
    expect(jsonHelp.exitCode).toBe(0);
    const parsed = JSON.parse(jsonHelp.stdout) as {
      ok: boolean;
      concepts: { instance: string; session: string };
      commands: Array<{ name: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.concepts.instance).toContain("Chrome profile");
    expect(parsed.concepts.session).toContain("task tab group");
    expect(parsed.commands.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        "goto",
        "click",
        "snapshot",
        "eval",
        "cookies",
        "storage",
        "wait",
        "get",
        "instance",
        "session",
        "batch",
      ]),
    );

    const unknown = await executeCli(["help", "nonexistent"]);
    expect(unknown.exitCode).toBe(2);
  });

  it("keeps every registered engine command represented in HELP_COMMANDS", () => {
    const documented = new Set<string>();
    for (const entry of HELP_COMMANDS) {
      documented.add(entry.name);
      for (const alias of entry.aliases ?? []) {
        documented.add(alias);
      }
    }
    const missing = COMMANDS.filter((c) => !documented.has(c.name)).map(
      (c) => c.name,
    );
    expect(missing).toEqual([]);
  });
});

describe("CLI commands routing (mocked DaemonClient)", () => {
  it("prints only task-N on session new in text/quiet mode and { sessionId, ... } in --json mode", async () => {
    let seenOptions: DaemonClientOptions | undefined;
    let seenParams: unknown;
    const createClient = (options: DaemonClientOptions) => {
      seenOptions = options;
      return {
        async request<M extends keyof ExtendedClientToDaemonMethods & string>(
          method: M,
          params: ExtendedClientToDaemonMethods[M]["params"],
        ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
          seenParams = { method, params };
          return {
            id: "task-4",
            name: "task-4",
            kind: "cli",
            persistent: true,
            instanceId: "instance-abc123",
            currentTabId: null,
            tabs: [],
            lastCallAt: 100,
            createdAt: 100,
            idleMs: 0,
          } as ExtendedClientToDaemonMethods[M]["result"];
        },
        close() {},
      };
    };

    const plain = await executeCli(["session", "new"], {
      env: {
        BROWSERMCP_SESSION: "task-1",
        BROWSERMCP_INSTANCE: "instance-abc123",
      },
      createClient,
    });
    expect(plain).toEqual({ stdout: "task-4", stderr: "", exitCode: 0 });
    expect(seenOptions?.session).toEqual({ kind: "cli", persistent: false });
    expect(seenParams).toEqual({
      method: "session/new",
      params: { instanceId: "instance-abc123", clientName: "browsermcp-cli" },
    });

    const json = await executeCli(["session", "new", "--json"], {
      createClient,
    });
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      sessionId: "task-4",
      id: "task-4",
    });
  });

  it("uses 'default' session when --session and BROWSERMCP_SESSION are omitted", async () => {
    let capturedHello: DaemonClientOptions["session"];
    let capturedCall: unknown;
    const createClient = (options: DaemonClientOptions) => {
      capturedHello = options.session;
      return {
        async request<M extends keyof ExtendedClientToDaemonMethods & string>(
          method: M,
          params: ExtendedClientToDaemonMethods[M]["params"],
        ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
          capturedCall = { method, params };
          return {
            ok: true,
            sessionId: "default",
            steps: [{ step: 1, command: "get title", ok: true, output: "Hi" }],
            exitCode: 0,
          } as ExtendedClientToDaemonMethods[M]["result"];
        },
        close() {},
      };
    };

    const res = await executeCli(["get", "title"], { env: {}, createClient });
    expect(res.exitCode).toBe(0);
    expect(capturedHello).toEqual({
      kind: "cli",
      id: "default",
      persistent: true,
    });
    expect(capturedCall).toEqual({
      method: "command/run",
      params: {
        sessionId: "default",
        commands: { kind: "argv", argv: ["get", "title"] },
        bail: true,
      },
    });
  });

  it("routes instance list|use|current and browser alias", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const createClient = () => ({
      async request<M extends keyof ExtendedClientToDaemonMethods & string>(
        method: M,
        params: ExtendedClientToDaemonMethods[M]["params"],
      ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
        calls.push({ method, params });
        if (method === "instance/list") {
          return {
            instances: [
              {
                id: "b1",
                instanceId: "instance-aaa111",
                label: "Work",
                connected: true,
                pairing: "paired",
                paused: false,
                tabs: 2,
                connectedAt: 1,
                usable: true,
                default: true,
              },
            ],
          } as ExtendedClientToDaemonMethods[M]["result"];
        }
        if (method === "instance/use") {
          return {
            sessionId: "task-2",
            instance: {
              id: "b1",
              instanceId: "instance-aaa111",
              label: "Work",
              connected: true,
              pairing: "paired",
              paused: false,
              tabs: 2,
              connectedAt: 1,
              usable: true,
              default: true,
            },
          } as ExtendedClientToDaemonMethods[M]["result"];
        }
        throw new Error("no session");
      },
      close() {},
    });

    const listRes = await executeCli(["browser", "list", "--quiet"], {
      createClient,
    });
    expect(listRes).toEqual({
      stdout: "instance-aaa111",
      stderr: "",
      exitCode: 0,
    });

    const useRes = await executeCli(
      ["-s", "task-2", "instance", "use", "instance-aaa111"],
      { createClient },
    );
    expect(useRes.exitCode).toBe(0);
    expect(useRes.stdout).toContain("instance-aaa111 (Work)");

    const curRes = await executeCli(["instance", "current"], { createClient });
    expect(curRes).toEqual({
      stdout: "instance-aaa111 (Work)",
      stderr: "",
      exitCode: 0,
    });
    expect(calls.map((c) => c.method)).toEqual([
      "instance/list",
      "instance/use",
      "instance/list",
      "session/info",
    ]);
  });

  it("delegates browsermcp mcp to runThin with parsed flags", async () => {
    let received: unknown;
    const res = await executeCli(
      [
        "mcp",
        "--caps",
        "cdp",
        "--port",
        "9012",
        "--instance",
        "instance-1",
        "--mode",
        "debugger",
      ],
      {
        runMcp: async (opts) => {
          received = opts;
        },
      },
    );
    expect(res.exitCode).toBe(0);
    expect(received).toMatchObject({
      capabilities: ["cdp"],
      port: 9012,
      session: { instanceId: "instance-1", mode: "debugger" },
    });
  });

  it("dynamically scales CLI RPC timeout from command --timeout and screenshot budgets and forwards --mode/--full", async () => {
    expect(
      computeCliRpcTimeoutMs({ kind: "argv", argv: ["get", "title"] }),
    ).toBe(120_000);
    expect(
      computeCliRpcTimeoutMs({
        kind: "argv",
        argv: ["screenshot", "--full", "--timeout", "120000"],
      }),
    ).toBe(140_000);
    expect(
      computeCliRpcTimeoutMs({
        kind: "argv",
        argv: ["screenshot", "--full"],
      }),
    ).toBe(120_000);
    expect(
      computeCliRpcTimeoutMs({
        kind: "batch",
        steps: [
          { kind: "lines", input: "wait --network --timeout 50000" },
          { kind: "argv", argv: ["screenshot", "--timeout", "60000"] },
        ],
      }),
    ).toBe(130_000);
    // Quoted `--timeout` inside text must not inflate the RPC timeout
    expect(
      computeCliRpcTimeoutMs({
        kind: "lines",
        input: 'fill e1 "--timeout 999999"',
      }),
    ).toBe(120_000);

    let seenTimeout: number | undefined;
    let seenParams: unknown;
    const res = await executeCli(
      [
        "--mode",
        "auto",
        "--full",
        "screenshot",
        "--full",
        "--format",
        "png",
        "--timeout",
        "110000",
      ],
      {
        createClient: () => ({
          async request<M extends keyof ExtendedClientToDaemonMethods & string>(
            method: M,
            params: ExtendedClientToDaemonMethods[M]["params"],
            opts?: { timeoutMs?: number },
          ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
            seenParams = { method, params };
            seenTimeout = opts?.timeoutMs;
            return {
              ok: true,
              sessionId: "default",
              steps: [{ step: 1, command: "screenshot", ok: true }],
              exitCode: 0,
            } as ExtendedClientToDaemonMethods[M]["result"];
          },
          close() {},
        }),
      },
    );
    expect(res.exitCode).toBe(0);
    expect(seenTimeout).toBe(130_000);
    expect(seenParams).toMatchObject({
      method: "command/run",
      params: { mode: "auto", full: true },
    });
  });

  it("routes `instance default` (get/set/clear) and marks ★ default / ● current in instance list & use", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const instances = [
      {
        id: "b1",
        instanceId: "instance-aaa111",
        label: "Personal",
        connected: true,
        pairing: "paired" as const,
        paused: false,
        tabs: 2,
        connectedAt: 1,
        usable: true,
        default: true,
        isDefault: true,
      },
      {
        id: "b2",
        instanceId: "instance-bbb222",
        label: "Work",
        connected: true,
        pairing: "paired" as const,
        paused: false,
        tabs: 3,
        connectedAt: 2,
        usable: true,
        default: false,
        isDefault: false,
      },
    ];
    let currentDefault: {
      instanceId: string | null;
      browserName?: string | null;
      online?: boolean;
      updatedBy?: "cli";
    } = {
      instanceId: "instance-aaa111",
      browserName: "Personal",
      online: true,
      updatedBy: "cli",
    };

    const createClient = () => ({
      async request<M extends keyof ExtendedClientToDaemonMethods & string>(
        method: M,
        params: ExtendedClientToDaemonMethods[M]["params"],
      ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
        calls.push({ method, params });
        if (method === "instance/default") {
          const p =
            params as ExtendedClientToDaemonMethods["instance/default"]["params"];
          if (p.action === "set") {
            currentDefault = {
              instanceId: "instance-bbb222",
              browserName: "Work",
              online: true,
              updatedBy: "cli",
            };
          } else if (p.action === "clear") {
            currentDefault = { instanceId: null, browserName: null };
          }
          return {
            defaultInstance: currentDefault,
            instances,
          } as ExtendedClientToDaemonMethods[M]["result"];
        }
        if (method === "instance/list") {
          return {
            instances,
            defaultInstance: currentDefault,
          } as ExtendedClientToDaemonMethods[M]["result"];
        }
        if (method === "session/info") {
          return {
            id: "task-9",
            name: "task-9",
            kind: "cli",
            persistent: true,
            instanceId: "instance-bbb222",
            currentTabId: null,
            tabs: [],
            lastCallAt: 1,
            createdAt: 1,
            idleMs: 0,
          } as ExtendedClientToDaemonMethods[M]["result"];
        }
        if (method === "instance/use") {
          return {
            sessionId: "task-9",
            instance: instances[1]!,
            source: "session",
          } as ExtendedClientToDaemonMethods[M]["result"];
        }
        throw new Error(`Unexpected method ${method}`);
      },
      close() {},
    });

    const getRes = await executeCli(["instance", "default"], { createClient });
    expect(getRes.exitCode).toBe(0);
    expect(getRes.stdout).toContain(
      "★ Global default: instance-aaa111 (Personal) [online, set via cli]",
    );

    const listRes = await executeCli(["-s", "task-9", "instance", "list"], {
      createClient,
    });
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).toContain("[★ default]");
    expect(listRes.stdout).toContain("[● current]");

    const useRes = await executeCli(
      ["-s", "task-9", "instance", "use", "Work"],
      { createClient },
    );
    expect(useRes.exitCode).toBe(0);
    expect(useRes.stdout).toContain("instance-bbb222 (Work)");
    expect(useRes.stdout).toContain("current session only");

    const setRes = await executeCli(["instance", "default", "Work", "--json"], {
      createClient,
    });
    expect(setRes.exitCode).toBe(0);
    expect(JSON.parse(setRes.stdout)).toMatchObject({
      ok: true,
      action: "set",
      defaultInstance: { instanceId: "instance-bbb222", browserName: "Work" },
    });

    const clearRes = await executeCli(["instance", "default", "--clear"], {
      createClient,
    });
    expect(clearRes.exitCode).toBe(0);
    expect(clearRes.stdout).toContain("cleared global default");

    expect(
      calls.filter((c) => c.method === "instance/default").map((c) => c.params),
    ).toEqual([
      { action: "get" },
      { action: "set", instance: "Work", updatedBy: "cli" },
      { action: "clear", updatedBy: "cli" },
    ]);
  });

  it("reports offline global default fallback in `instance current` for unbound sessions and respects explicit session binding", async () => {
    const offlineDefault = {
      instanceId: "instance-off002",
      browserName: "Secondary",
      online: false,
    };
    const onlineFallback = [
      {
        id: "b1",
        instanceId: "instance-on0001",
        label: "Primary",
        connected: true,
        pairing: "paired" as const,
        paused: false,
        tabs: 1,
        connectedAt: 1,
        usable: true,
        default: true,
        isDefault: false,
      },
    ];

    const makeClient =
      (sessionInfo: {
        instanceId?: string;
        instanceSource?: "explicit" | "session" | "default" | "fallback";
      }) =>
      () => ({
        async request<M extends keyof ExtendedClientToDaemonMethods & string>(
          method: M,
        ): Promise<ExtendedClientToDaemonMethods[M]["result"]> {
          if (method === "instance/list") {
            return {
              instances: onlineFallback,
              defaultInstance: offlineDefault,
            } as ExtendedClientToDaemonMethods[M]["result"];
          }
          if (method === "session/info") {
            return {
              id: "task-fb",
              name: "task-fb",
              kind: "cli",
              persistent: true,
              ...(sessionInfo.instanceId
                ? { instanceId: sessionInfo.instanceId }
                : {}),
              ...(sessionInfo.instanceSource
                ? { instanceSource: sessionInfo.instanceSource }
                : {}),
              currentTabId: null,
              tabs: [],
              lastCallAt: 1,
              createdAt: 1,
              idleMs: 0,
            } as ExtendedClientToDaemonMethods[M]["result"];
          }
          throw new Error(`Unexpected method ${method}`);
        },
        close() {},
      });

    // Unbound session (no instanceId on session/info) -> fallback with offline default notice
    const unbound = await executeCli(["-s", "task-fb", "instance", "current"], {
      createClient: makeClient({}),
    });
    expect(unbound.exitCode).toBe(0);
    expect(unbound.stdout).toBe(
      "instance-on0001 (Primary) [fallback; global default instance-off002 offline]",
    );

    // Dynamically resolved fallback session (instanceSource: "fallback") -> still treated as fallback, NOT session-pinned
    const dynamicFallback = await executeCli(
      ["-s", "task-fb", "instance", "current", "--json"],
      {
        createClient: makeClient({
          instanceId: "instance-on0001",
          instanceSource: "fallback",
        }),
      },
    );
    expect(dynamicFallback.exitCode).toBe(0);
    expect(JSON.parse(dynamicFallback.stdout)).toMatchObject({
      ok: true,
      instanceId: "instance-on0001",
      source: "fallback",
      offlineDefaultInstanceId: "instance-off002",
    });

    // Manually bound session (`instance use` -> instanceSource: "session") -> marked as ● current
    const pinned = await executeCli(["-s", "task-fb", "instance", "current"], {
      createClient: makeClient({
        instanceId: "instance-on0001",
        instanceSource: "session",
      }),
    });
    expect(pinned.exitCode).toBe(0);
    expect(pinned.stdout).toBe("instance-on0001 (Primary) [● current]");
  });
});

describe("CLI end-to-end against stub daemon", () => {
  let home: string;
  let port: number;
  const pids = new Set<number>();

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "browsermcp-cli-home-"));
    const server = net.createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    port = (server.address() as net.AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
  });

  afterEach(() => {
    const info = readDaemonInfo(daemonInfoPath(home, port));
    if (info) pids.add(info.pid);
    for (const pid of pids) {
      try {
        process.kill(pid);
      } catch {
        // already stopped
      }
    }
    pids.clear();
    rmSync(home, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it("allocates a persistent session, runs argv & JSON batch commands, and closes the session", async () => {
    const deps = {
      home,
      port,
      version: "2.0.0",
      daemonCommand: [
        process.execPath,
        inject("stubDaemon"),
        "--test-version=2.0.0",
      ],
      log: () => {},
    };

    const alloc = await executeCli(
      ["--port", String(port), "session", "new"],
      deps,
    );
    expect(alloc).toEqual({ stdout: "task-1", stderr: "", exitCode: 0 });

    const pidRes = await executeCli(
      ["--port", String(port), "--session", "task-1", "-q", "pid"],
      deps,
    );
    expect(pidRes.exitCode).toBe(0);
    pids.add(Number(pidRes.stdout));

    const batchJson = await executeCli(
      [
        "--port",
        String(port),
        "--session",
        "task-1",
        "batch",
        "--stdin",
        "--json",
      ],
      {
        ...deps,
        readStdin: async () =>
          JSON.stringify([
            ["echo", "first step"],
            ["echo", 'second "quoted" step'],
          ]),
      },
    );
    expect(batchJson.exitCode).toBe(0);
    const parsed = JSON.parse(batchJson.stdout) as {
      ok: boolean;
      sessionId: string;
      steps: Array<{ output?: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.sessionId).toBe("task-1");
    expect(parsed.steps.map((s) => s.output)).toEqual([
      "first step",
      'second "quoted" step',
    ]);

    const failBatch = await executeCli(
      [
        "--port",
        String(port),
        "--session",
        "task-1",
        "--keep-going",
        "batch",
        "unknown_cmd",
        "echo survived",
      ],
      deps,
    );
    expect(failBatch.exitCode).toBe(1);
    expect(failBatch.stdout).toContain("✓ echo survived");
    expect(failBatch.stderr).toContain("Unknown stub command");

    const closeRes = await executeCli(
      ["--port", String(port), "--session", "task-1", "close"],
      deps,
    );
    expect(closeRes.exitCode).toBe(0);
    expect(closeRes.stdout).toContain("closed task-1");
  });
});

describe("Thin and CLI architectural boundaries", () => {
  it("never imports playwright-core, relay/, or commands/engine in src/thin/ or src/cli/", () => {
    const srcRoot = path.resolve(import.meta.dirname, "..");
    for (const dir of ["thin", "cli"]) {
      const fullDir = path.join(srcRoot, dir);
      for (const file of readdirSync(fullDir)) {
        if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
        const source = readFileSync(path.join(fullDir, file), "utf8");
        expect(source, `${dir}/${file}`).not.toMatch(
          /from\s+["'](?:playwright-core|@\/relay\/|@\/commands\/engine)/,
        );
      }
    }
  });
});
