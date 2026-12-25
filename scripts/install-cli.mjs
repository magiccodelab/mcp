#!/usr/bin/env node
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function parseInstallArgs(argv, env = process.env) {
  let binDir = path.join(homedir(), ".local", "bin");
  if (env.BROWSERMCP_BIN_DIR?.trim()) {
    binDir = path.resolve(env.BROWSERMCP_BIN_DIR.trim());
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin-dir" || arg.startsWith("--bin-dir=")) {
      const value = arg.includes("=") ? arg.split("=", 2)[1] : argv[++i];
      if (!value?.trim()) {
        throw new Error("--bin-dir requires a directory path");
      }
      binDir = path.resolve(value.trim());
    } else if (arg === "-h" || arg === "--help") {
      return { help: true, binDir };
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { help: false, binDir };
}

function readMcpVersion(rootDir) {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(rootDir, "packages/mcp/package.json"), "utf8"),
    );
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function findRunningDaemonsFromState(env = process.env) {
  const home = env.BROWSER_MCP_HOME?.trim()
    ? path.resolve(env.BROWSER_MCP_HOME.trim())
    : path.join(homedir(), ".browsermcp");
  if (!existsSync(home)) return [];
  const running = [];
  for (const name of readdirSync(home)) {
    if (name !== "daemon.json" && !/^daemon-\d+\.json$/.test(name)) continue;
    try {
      const info = JSON.parse(readFileSync(path.join(home, name), "utf8"));
      if (
        info &&
        typeof info.pid === "number" &&
        typeof info.port === "number" &&
        isPidAlive(info.pid)
      ) {
        running.push({
          port: info.port,
          pid: info.pid,
          version: typeof info.version === "string" ? info.version : undefined,
        });
      }
    } catch {
      // Ignore malformed state files
    }
  }
  return running;
}

export function installCli(
  argv = [],
  {
    rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    env = process.env,
    platform = process.platform,
    checkRunningDaemons = false,
  } = {},
) {
  const parsed = parseInstallArgs(argv, env);
  if (parsed.help) {
    return {
      help: true,
      binDir: parsed.binDir,
      links: [],
      inPath: true,
      runningDaemons: [],
    };
  }

  const distDir = path.join(rootDir, "packages/mcp/dist");
  const version = readMcpVersion(rootDir);
  const daemonFile = path.join(distDir, "daemon.js");
  if (!existsSync(daemonFile)) {
    throw new Error(
      `Missing built daemon ${daemonFile}. Run \`pnpm --filter @browsermcp/mcp build\` first.`,
    );
  }
  const binaries = [
    { name: "browsermcp", target: path.join(distDir, "cli.js") },
    { name: "mcp-server-browsermcp", target: path.join(distDir, "index.js") },
  ];

  for (const bin of binaries) {
    if (!existsSync(bin.target)) {
      throw new Error(
        `Missing built binary ${bin.target}. Run \`pnpm --filter @browsermcp/mcp build\` first.`,
      );
    }
    if (platform !== "win32") {
      chmodSync(bin.target, 0o755);
    }
  }

  mkdirSync(parsed.binDir, { recursive: true });

  const links = [];
  for (const bin of binaries) {
    if (platform === "win32") {
      const cmdPath = path.join(parsed.binDir, `${bin.name}.cmd`);
      writeFileSync(
        cmdPath,
        `@echo off\r\nnode "${bin.target}" %*\r\n`,
        "utf8",
      );
      links.push({ name: bin.name, dest: cmdPath, target: bin.target });
    } else {
      const dest = path.join(parsed.binDir, bin.name);
      rmSync(dest, { force: true });
      symlinkSync(bin.target, dest);
      links.push({ name: bin.name, dest, target: bin.target });
    }
  }

  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const resolvedBinDir = path.resolve(parsed.binDir);
  const inPath = pathDirs.some(
    (entry) => path.resolve(entry) === resolvedBinDir,
  );
  const runningDaemons = checkRunningDaemons
    ? findRunningDaemonsFromState(env)
    : [];

  return {
    help: false,
    binDir: parsed.binDir,
    links,
    inPath,
    version,
    runningDaemons,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
}

if (isMainModule()) {
  try {
    const result = installCli(process.argv.slice(2), {
      checkRunningDaemons: true,
    });
    if (result.help) {
      console.log(
        "Usage: node scripts/install-cli.mjs [--bin-dir <dir>] (default: ~/.local/bin)",
      );
      process.exit(0);
    }
    const verSuffix = result.version ? ` (v${result.version})` : "";
    for (const link of result.links) {
      console.log(
        `Installed ${link.name}${verSuffix} -> ${link.target} (${link.dest})`,
      );
    }
    if (!result.inPath) {
      console.log(
        `Note: ${result.binDir} is not in PATH. Add: export PATH="${result.binDir}:$PATH"`,
      );
    }
    if (result.runningDaemons.length > 0) {
      const summary = result.runningDaemons
        .map(
          (d) =>
            `port ${d.port} (pid ${d.pid}${d.version ? `, v${d.version}` : ""})`,
        )
        .join(", ");
      console.log(
        `Note: running daemon detected: ${summary}. Run \`browsermcp daemon restart\` to load the newly built daemon.js.`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
