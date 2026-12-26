import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";

import { executeCli } from "@/cli/commands";
import { formatDoctorReport, runDoctor } from "@/cli/doctor";
import { fetchStatus, readDaemonInfo, writeDaemonInfo } from "@/daemon/info";
import { daemonInfoPath } from "@/daemon/paths";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port >= 9009 && port <= 9012 ? await freePort() : port;
}

describe("CLI version & daemon subcommands", () => {
  let home: string;
  let port: number;
  const pids = new Set<number>();

  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "browsermcp-daemon-admin-"));
    port = await freePort();
  });

  afterEach(() => {
    const info = readDaemonInfo(daemonInfoPath(home, port));
    if (info && info.pid !== process.pid) pids.add(info.pid);
    for (const pid of pids) {
      if (pid === process.pid) continue;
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

  it("reports version, protocol, and running daemons with needsUpgrade detection", async () => {
    const legacy = http.createServer((req, res) => {
      if (req.url?.startsWith("/browsermcp/status")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            product: "browsermcp",
            version: "2.5.0",
            protocol: 1,
            minProtocol: 1,
            pid: 77777,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      legacy.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: 77777,
      version: "2.5.0",
      token: "tok",
    });

    try {
      const verRes = await executeCli(
        ["--port", String(port), "version", "--json"],
        {
          home,
          version: "2.6.0",
        },
      );
      expect(verRes.exitCode).toBe(0);
      const verJson = JSON.parse(verRes.stdout) as {
        ok: boolean;
        name: string;
        version: string;
        protocolVersion: number;
        clientProtocolVersion: number;
        daemons: Array<{
          port: number;
          needsUpgrade: boolean;
          version: string;
        }>;
      };
      expect(verJson.name).toBe("browsermcp");
      expect(verJson.version).toBe("2.6.0");
      expect(verJson.protocolVersion).toBe(2);
      expect(verJson.clientProtocolVersion).toBe(2);

      const flagVerRes = await executeCli(["--version", "--json"], {
        home,
        version: "2.6.0",
      });
      expect(JSON.parse(flagVerRes.stdout)).toEqual({
        ok: true,
        name: "browsermcp",
        version: "2.6.0",
        protocolVersion: 2,
        clientProtocolVersion: 2,
      });
      expect(verJson.daemons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            port,
            version: "2.5.0",
            needsUpgrade: true,
          }),
        ]),
      );

      const statusRes = await executeCli(
        ["--port", String(port), "daemon", "status"],
        {
          home,
          version: "2.6.0",
        },
      );
      expect(statusRes.exitCode).toBe(0);
      expect(statusRes.stdout).toContain(`port ${port}`);
      expect(statusRes.stdout).toContain("version=2.5.0");
      expect(statusRes.stdout).toContain("[needsUpgrade]");
    } finally {
      legacy.closeAllConnections();
      legacy.close();
    }
  });

  it("restarts and stops real stub daemons cleanly via daemon restart/stop", async () => {
    const deps = {
      home,
      port,
      version: "2.6.0",
      daemonCommand: [
        process.execPath,
        inject("stubDaemon"),
        "--test-version=2.6.0",
      ],
      log: () => {},
    };

    const restart1 = await executeCli(
      ["daemon", "restart", "--port", String(port), "--json"],
      deps,
    );
    expect(restart1.exitCode).toBe(0);
    const body1 = JSON.parse(restart1.stdout) as {
      ok: boolean;
      started: { port: number; pid: number; version: string; protocol: number };
    };
    expect(body1.ok).toBe(true);
    expect(body1.started.port).toBe(port);
    expect(body1.started.version).toBe("2.6.0");
    expect(body1.started.protocol).toBe(2);
    pids.add(body1.started.pid);

    const restart2 = await executeCli(
      ["daemon", "restart", "--port", String(port), "--json"],
      deps,
    );
    expect(restart2.exitCode).toBe(0);
    const body2 = JSON.parse(restart2.stdout) as {
      stopped: Array<{ pid: number }>;
      started: { pid: number };
    };
    expect(body2.stopped.map((d) => d.pid)).toEqual([body1.started.pid]);
    expect(body2.started.pid).not.toBe(body1.started.pid);
    pids.add(body2.started.pid);

    const stopRes = await executeCli(
      ["daemon", "stop", "--port", String(port)],
      deps,
    );
    expect(stopRes.exitCode).toBe(0);
    expect(stopRes.stdout).toContain(`stopped port ${port}`);
    expect(await fetchStatus(port, 200)).toBeNull();
  });

  it("supports `browsermcp status` shortcut and `browsermcp doctor [--json]` diagnostics", async () => {
    const deps = {
      home,
      port,
      version: "2.7.0",
      daemonCommand: [
        process.execPath,
        inject("stubDaemon"),
        "--test-version=2.7.0",
      ],
      log: () => {},
    };

    // Start a real stub daemon on `port`
    const started = await executeCli(
      ["daemon", "start", "--port", String(port), "--json"],
      deps,
    );
    expect(started.exitCode).toBe(0);
    const startJson = JSON.parse(started.stdout) as {
      started: { pid: number };
    };
    pids.add(startJson.started.pid);

    // Plant a zombie starting file so doctor detects it
    writeFileSync(
      path.join(home, `daemon-${port}.starting.json`),
      JSON.stringify({ version: "2.5.0", pid: 999_999_993, at: Date.now() }),
    );

    const statusRes = await executeCli(
      ["status", "--port", String(port)],
      deps,
    );
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.stdout).toContain(`port ${port}`);
    expect(statusRes.stdout).toContain("version=2.7.0");

    const doctorJsonRes = await executeCli(
      ["doctor", "--port", String(port), "--json"],
      deps,
    );
    // Stub daemon has no connected browser extension, so NO_CONNECTED_BROWSER is an error
    expect(doctorJsonRes.exitCode).toBe(1);
    const report = JSON.parse(doctorJsonRes.stdout) as {
      ok: boolean;
      cliVersion: string;
      ports: Array<{ port: number; status: string; version: string | null }>;
      stateFiles: Array<{ name: string; stale?: boolean }>;
      issues: Array<{ code: string; severity: string }>;
      suggestedActions: Array<{ code: string; autoFixable: boolean }>;
    };
    expect(report.ok).toBe(false);
    expect(report.cliVersion).toBe("2.7.0");
    expect(report.ports).toEqual([
      expect.objectContaining({
        port,
        status: "our-daemon",
        version: "2.7.0",
      }),
    ]);
    expect(report.stateFiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: `daemon-${port}.starting.json`,
          stale: true,
        }),
      ]),
    );
    expect(report.issues.map((i) => i.code)).toContain("ZOMBIE_STARTING_FILE");
    expect(report.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "NO_CONNECTED_BROWSER",
          severity: "error",
        }),
      ]),
    );
    expect(report.suggestedActions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "ZOMBIE_STARTING_FILE",
          autoFixable: true,
        }),
      ]),
    );

    const doctorTextRes = await executeCli(
      ["doctor", "--port", String(port)],
      deps,
    );
    expect(doctorTextRes.exitCode).toBe(1);
    const doctorTextOut = doctorTextRes.stdout || doctorTextRes.stderr;
    expect(doctorTextOut).toContain("Browser MCP Doctor");
    expect(doctorTextOut).toContain("our-daemon");
    expect(doctorTextOut).toContain("ZOMBIE_STARTING_FILE");
    expect(doctorTextOut).toContain("Suggested actions:");

    const doctorStrictRes = await executeCli(
      ["doctor", "--port", String(port), "--strict", "--json"],
      deps,
    );
    expect(doctorStrictRes.exitCode).toBe(1);
    expect(JSON.parse(doctorStrictRes.stdout)).toMatchObject({
      ok: false,
      healthy: false,
    });

    const reuseNoIdle = await executeCli(
      ["daemon", "start", "--port", String(port), "--no-idle-exit", "--json"],
      deps,
    );
    expect(reuseNoIdle.exitCode).toBe(0);
    expect(JSON.parse(reuseNoIdle.stdout)).toMatchObject({
      alreadyRunning: true,
      noIdleExit: null,
      requestedNoIdleExit: true,
    });
  });

  it("displays global default instance & offline fallback warnings in `status` and `doctor`", async () => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/browsermcp/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            product: "browsermcp",
            version: "2.7.0",
            protocol: 2,
            minProtocol: 1,
            pid: 77778,
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            connectedInstances: 1,
            defaultInstance: {
              instanceId: "instance-offline1",
              browserName: "Home Chrome",
              online: false,
            },
            resolvedDefault: {
              browserId: "b2",
              instanceId: "instance-work02",
              name: "Work Chrome",
              source: "fallback",
              offlineDefaultInstanceId: "instance-offline1",
            },
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/diagnostics") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            uptimeMs: 1200,
            activeSessions: 0,
            draining: false,
            unhandledRejections: 0,
            defaultInstance: {
              instanceId: "instance-offline1",
              browserName: "Home Chrome",
              online: false,
            },
            resolvedDefault: {
              browserId: "b2",
              instanceId: "instance-work02",
              name: "Work Chrome",
              source: "fallback",
              offlineDefaultInstanceId: "instance-offline1",
            },
            instances: [
              {
                instanceId: "instance-work02",
                label: "Work Chrome",
                connected: true,
                pairing: "paired",
                paused: false,
                tabCount: 1,
                capabilities: ["nativeTabOps"],
                isDefault: false,
                isGlobalDefault: false,
              },
            ],
            attachedTabs: [],
            extensionDiagnostics: [],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      server.listen(port, "127.0.0.1", resolve),
    );
    writeDaemonInfo(daemonInfoPath(home, port), {
      port,
      pid: 77778,
      version: "2.7.0",
      token: "tok-default-diag",
    });

    try {
      const statusRes = await executeCli(["status", "--port", String(port)], {
        home,
        version: "2.7.0",
      });
      expect(statusRes.exitCode).toBe(0);
      expect(statusRes.stdout).toContain(
        "★ default=instance-offline1 (Home Chrome) [offline -> fallback instance-work02 (Work Chrome)]",
      );

      const doctorRes = await executeCli(["doctor", "--port", String(port)], {
        home,
        version: "2.7.0",
      });
      // Missing extension capabilities is a blocking error
      expect(doctorRes.exitCode).toBe(1);
      const doctorOut = doctorRes.stdout || doctorRes.stderr;
      expect(doctorOut).toContain(
        "Default instance: ★ instance-offline1 (Home Chrome) [offline -> fallback instance-work02 (Work Chrome)]",
      );
      expect(doctorOut).toContain("DEFAULT_INSTANCE_OFFLINE");
      expect(doctorOut).toContain("EXTENSION_CAPABILITY_MISSING");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("supports runDoctor({ fix: true }) to clean zombie locks and protect sandbox-isolated host daemons", async () => {
    const zombieStarting = path.join(home, `daemon-${port}.starting.json`);
    const zombieLock = path.join(home, `daemon-${port}.start.lock`);
    writeFileSync(
      zombieStarting,
      JSON.stringify({ version: "2.5.0", pid: 999_999_991, at: Date.now() }),
    );
    writeFileSync(
      zombieLock,
      JSON.stringify({ version: "2.5.0", pid: 999_999_992, at: Date.now() }),
    );

    const fixed = await runDoctor({
      home,
      port,
      currentVersion: "2.7.2",
      fix: true,
    });
    expect(existsSync(zombieStarting)).toBe(false);
    expect(existsSync(zombieLock)).toBe(false);
    expect(fixed.fixesApplied).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "ZOMBIE_STARTING_FILE",
          action: "remove-stale-file",
          ok: true,
        }),
      ]),
    );
    expect(formatDoctorReport(fixed)).toContain("Fixes applied:");

    // Simulate sandbox isolation: live host PID in daemon-<port>.json, but port is unreachable
    const liveInfoFile = daemonInfoPath(home, port);
    writeDaemonInfo(liveInfoFile, {
      port,
      pid: process.pid,
      version: "2.7.2",
      token: "host-tok",
    });
    writeFileSync(
      zombieLock,
      JSON.stringify({ version: "2.5.0", pid: 999_999_992, at: Date.now() }),
    );
    let restartCalled = false;
    const sandboxReport = await runDoctor({
      home,
      port,
      currentVersion: "2.7.2",
      fix: true,
      restartDaemon: async () => {
        restartCalled = true;
        return { ok: true };
      },
    });
    expect(sandboxReport.ok).toBe(false);
    expect(sandboxReport.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "SANDBOX_LOOPBACK_ISOLATED",
          severity: "error",
        }),
      ]),
    );
    expect(restartCalled).toBe(false);
    expect(existsSync(liveInfoFile)).toBe(true);
    rmSync(liveInfoFile, { force: true });
    expect(sandboxReport.fixesApplied).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "SANDBOX_LOOPBACK_ISOLATED",
          action: "skip-sandbox",
          ok: false,
        }),
      ]),
    );
  });
});

describe("Root bump-version & install-cli scripts", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(tmpdir(), "browsermcp-scripts-"));
    mkdirSync(path.join(tmpRoot, "packages/mcp/dist"), { recursive: true });
    mkdirSync(path.join(tmpRoot, "apps/extension"), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, "packages/mcp/package.json"),
      JSON.stringify({ name: "@browsermcp/mcp", version: "2.6.0" }, null, 2),
    );
    writeFileSync(
      path.join(tmpRoot, "apps/extension/package.json"),
      JSON.stringify(
        { name: "@browsermcp/extension", version: "2.3.0" },
        null,
        2,
      ),
    );
    writeFileSync(
      path.join(tmpRoot, "packages/mcp/dist/cli.js"),
      "#!/usr/bin/env node\nconsole.log('cli');\n",
    );
    writeFileSync(
      path.join(tmpRoot, "packages/mcp/dist/index.js"),
      "#!/usr/bin/env node\nconsole.log('mcp');\n",
    );
    writeFileSync(
      path.join(tmpRoot, "packages/mcp/dist/daemon.js"),
      "console.log('daemon');\n",
    );
    chmodSync(path.join(tmpRoot, "packages/mcp/dist/cli.js"), 0o644);
    chmodSync(path.join(tmpRoot, "packages/mcp/dist/index.js"), 0o644);
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("bumps versions with patch/minor/major/explicit and --target/--dry-run", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const mod = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/bump-version.mjs")).href
    )) as {
      runBumpVersion: (
        argv: string[],
        opts?: { rootDir?: string },
      ) => { changes: Array<{ target: string; from: string; to: string }> };
    };

    const dry = mod.runBumpVersion(["minor", "--target", "mcp", "--dry-run"], {
      rootDir: tmpRoot,
    });
    expect(dry.changes).toEqual([
      expect.objectContaining({ target: "mcp", from: "2.6.0", to: "2.7.0" }),
    ]);
    expect(
      JSON.parse(
        readFileSync(path.join(tmpRoot, "packages/mcp/package.json"), "utf8"),
      ).version,
    ).toBe("2.6.0");

    mod.runBumpVersion(["patch", "--target", "all"], { rootDir: tmpRoot });
    expect(
      JSON.parse(
        readFileSync(path.join(tmpRoot, "packages/mcp/package.json"), "utf8"),
      ).version,
    ).toBe("2.6.1");
    expect(
      JSON.parse(
        readFileSync(path.join(tmpRoot, "apps/extension/package.json"), "utf8"),
      ).version,
    ).toBe("2.3.1");

    mod.runBumpVersion(["3.0.0", "--target", "extension"], {
      rootDir: tmpRoot,
    });
    expect(
      JSON.parse(
        readFileSync(path.join(tmpRoot, "apps/extension/package.json"), "utf8"),
      ).version,
    ).toBe("3.0.0");
  });

  it("installs symlinks and executable bits into --bin-dir without touching real system paths", async () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../../..");
    const mod = (await import(
      pathToFileURL(path.join(repoRoot, "scripts/install-cli.mjs")).href
    )) as {
      installCli: (
        argv: string[],
        opts?: {
          rootDir?: string;
          env?: NodeJS.ProcessEnv;
          platform?: string;
          checkRunningDaemons?: boolean;
          runRestart?: (cliPath: string) => void;
        },
      ) => {
        binDir: string;
        links: Array<{ name: string; dest: string; target: string }>;
        inPath: boolean;
        version?: string;
        runningDaemons: Array<{ port: number; pid: number; version?: string }>;
      };
    };

    const binDir = path.join(tmpRoot, "bin");
    const shadowDir = path.join(tmpRoot, "shadow-bin");
    const fakeHome = path.join(tmpRoot, "home");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(shadowDir, { recursive: true });
    writeFileSync(
      path.join(shadowDir, "browsermcp"),
      "#!/usr/bin/env node\nconsole.log('old');\n",
    );
    writeFileSync(
      path.join(fakeHome, "daemon.json"),
      JSON.stringify({ port: 19999, pid: process.pid, version: "2.5.0" }),
    );
    const restartedPaths: string[] = [];
    const res = mod.installCli(["--bin-dir", binDir, "--restart"], {
      rootDir: tmpRoot,
      env: {
        PATH: `${shadowDir}:${binDir}:/usr/bin`,
        BROWSER_MCP_HOME: fakeHome,
      },
      platform: "linux",
      checkRunningDaemons: true,
      runRestart: (cliPath: string) => {
        restartedPaths.push(cliPath);
      },
    }) as {
      binDir: string;
      links: Array<{ name: string; dest: string; target: string }>;
      inPath: boolean;
      version?: string;
      shadowedBinaries: Array<{
        name: string;
        path: string;
        precedesTarget: boolean;
      }>;
      runningDaemons: Array<{ port: number; pid: number; version?: string }>;
      versionMismatches: Array<{ port: number; pid: number; version?: string }>;
      restarted: boolean;
    };

    expect(res.inPath).toBe(true);
    expect(res.version).toBe("2.6.0");
    expect(res.restarted).toBe(true);
    expect(restartedPaths).toEqual([
      path.join(tmpRoot, "packages/mcp/dist/cli.js"),
    ]);
    expect(res.shadowedBinaries).toEqual([
      expect.objectContaining({
        name: "browsermcp",
        path: path.join(shadowDir, "browsermcp"),
        precedesTarget: true,
      }),
    ]);
    expect(res.versionMismatches).toEqual([
      expect.objectContaining({
        port: 19999,
        pid: process.pid,
        version: "2.5.0",
      }),
    ]);
    expect(res.runningDaemons).toEqual([
      expect.objectContaining({
        port: 19999,
        pid: process.pid,
        version: "2.5.0",
      }),
    ]);
    expect(res.links.map((l) => l.name)).toEqual([
      "browsermcp",
      "mcp-server-browsermcp",
    ]);

    const cliLink = path.join(binDir, "browsermcp");
    const mcpLink = path.join(binDir, "mcp-server-browsermcp");
    expect(lstatSync(cliLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(cliLink)).toBe(
      path.join(tmpRoot, "packages/mcp/dist/cli.js"),
    );
    expect(readlinkSync(mcpLink)).toBe(
      path.join(tmpRoot, "packages/mcp/dist/index.js"),
    );
    expect(
      statSync(path.join(tmpRoot, "packages/mcp/dist/cli.js")).mode & 0o111,
    ).not.toBe(0);
    expect(
      statSync(path.join(tmpRoot, "packages/mcp/dist/index.js")).mode & 0o111,
    ).not.toBe(0);

    rmSync(path.join(tmpRoot, "packages/mcp/dist/daemon.js"));
    expect(() =>
      mod.installCli(["--bin-dir", binDir], {
        rootDir: tmpRoot,
        env: { PATH: binDir },
        platform: "linux",
      }),
    ).toThrow(/Missing built daemon/);
  });
});
