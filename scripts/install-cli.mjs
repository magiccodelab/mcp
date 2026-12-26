#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function parseInstallArgs(argv, env = process.env) {
  let binDir = path.join(homedir(), ".local", "bin");
  let restart = false;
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
    } else if (arg === "--restart") {
      restart = true;
    } else if (arg === "-h" || arg === "--help") {
      return { help: true, binDir, restart };
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { help: false, binDir, restart };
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

export function findShadowedBinaries(
  binDir,
  binaryNames,
  env = process.env,
  platform = process.platform,
) {
  const resolvedBinDir = path.resolve(binDir);
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const seenDirs = new Set();
  const shadowed = [];
  let seenTargetDir = false;

  for (const rawDir of pathDirs) {
    const dir = path.resolve(rawDir);
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    if (dir === resolvedBinDir) {
      seenTargetDir = true;
      continue;
    }
    for (const name of binaryNames) {
      const candidateName = platform === "win32" ? `${name}.cmd` : name;
      const candidatePath = path.join(dir, candidateName);
      if (!existsSync(candidatePath)) continue;
      let resolvedPath;
      try {
        resolvedPath = realpathSync(candidatePath);
      } catch {
        resolvedPath = undefined;
      }
      shadowed.push({
        name,
        path: candidatePath,
        ...(resolvedPath ? { realpath: resolvedPath } : {}),
        precedesTarget: !seenTargetDir,
      });
    }
  }

  return shadowed;
}

export function findRunningDaemonsFromState(
  env = process.env,
  { daemonFile } = {},
) {
  const home = env.BROWSER_MCP_HOME?.trim()
    ? path.resolve(env.BROWSER_MCP_HOME.trim())
    : path.join(homedir(), ".browsermcp");
  if (!existsSync(home)) return [];
  let daemonMtimeMs;
  if (daemonFile) {
    try {
      daemonMtimeMs = statSync(daemonFile).mtimeMs;
    } catch {
      daemonMtimeMs = undefined;
    }
  }
  const running = [];
  for (const name of readdirSync(home)) {
    if (name !== "daemon.json" && !/^daemon-\d+\.json$/.test(name)) continue;
    try {
      const infoPath = path.join(home, name);
      const info = JSON.parse(readFileSync(infoPath, "utf8"));
      if (
        info &&
        typeof info.pid === "number" &&
        typeof info.port === "number" &&
        isPidAlive(info.pid)
      ) {
        let staleBuild = false;
        if (daemonMtimeMs !== undefined) {
          try {
            const infoMtimeMs = statSync(infoPath).mtimeMs;
            staleBuild = daemonMtimeMs > infoMtimeMs + 2_000;
          } catch {
            // ignore stat error
          }
        }
        running.push({
          port: info.port,
          pid: info.pid,
          version: typeof info.version === "string" ? info.version : undefined,
          ...(staleBuild ? { staleBuild: true } : {}),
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
    runRestart = (cliPath) => {
      execFileSync(process.execPath, [cliPath, "daemon", "restart"], {
        env,
        stdio: "inherit",
      });
    },
  } = {},
) {
  const parsed = parseInstallArgs(argv, env);
  if (parsed.help) {
    return {
      help: true,
      binDir: parsed.binDir,
      restart: parsed.restart,
      links: [],
      inPath: true,
      shadowedBinaries: [],
      runningDaemons: [],
      versionMismatches: [],
      restarted: false,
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
  const shadowedBinaries = findShadowedBinaries(
    parsed.binDir,
    binaries.map((b) => b.name),
    env,
    platform,
  );
  const runningDaemons = checkRunningDaemons
    ? findRunningDaemonsFromState(env, { daemonFile })
    : [];
  const versionMismatches = version
    ? runningDaemons.filter((d) => d.version && d.version !== version)
    : [];

  let restarted = false;
  if (parsed.restart) {
    runRestart(path.join(distDir, "cli.js"));
    restarted = true;
  }

  return {
    help: false,
    binDir: parsed.binDir,
    restart: parsed.restart,
    links,
    inPath,
    version,
    shadowedBinaries,
    runningDaemons,
    versionMismatches,
    restarted,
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
        "Usage: node scripts/install-cli.mjs [--bin-dir <dir>] [--restart] (default: ~/.local/bin)",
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
    if (result.shadowedBinaries.length > 0) {
      console.log("Warning: duplicate binaries found elsewhere in PATH:");
      for (const shadow of result.shadowedBinaries) {
        const order = shadow.precedesTarget
          ? "SHADOWS installed binary (earlier in PATH)"
          : "secondary duplicate (later in PATH)";
        const targetNote = shadow.realpath ? ` -> ${shadow.realpath}` : "";
        console.log(`  - ${shadow.path}${targetNote} [${order}]`);
      }
      const rmCmd = result.shadowedBinaries
        .map((s) => JSON.stringify(s.path))
        .join(" ");
      console.log(`  Clean up stale links if unwanted: rm -f ${rmCmd}`);
    }
    if (result.runningDaemons.length > 0 && !result.restarted) {
      const summary = result.runningDaemons
        .map((d) => {
          const tags = [];
          if (d.version) tags.push(`v${d.version}`);
          if (result.version && d.version && d.version !== result.version) {
            tags.push(`mismatch with v${result.version}`);
          }
          if (d.staleBuild) tags.push("stale build");
          return `port ${d.port} (pid ${d.pid}${tags.length ? `, ${tags.join("; ")}` : ""})`;
        })
        .join(", ");
      console.log(
        `Note: running daemon detected: ${summary}. Run \`browsermcp daemon restart\` (or re-run with \`--restart\`) to load the newly built daemon.js.`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
