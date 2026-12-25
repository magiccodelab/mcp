#!/usr/bin/env node
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const VALID_TARGETS = new Set(["mcp", "extension", "all"]);

export function bumpSemver(current, spec) {
  const match = SEMVER_PATTERN.exec(current);
  if (!match) {
    throw new Error(`Invalid current version: ${current}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);

  if (spec === "patch") return `${major}.${minor}.${patch + 1}`;
  if (spec === "minor") return `${major}.${minor + 1}.0`;
  if (spec === "major") return `${major + 1}.0.0`;
  if (SEMVER_PATTERN.test(spec)) return spec;

  throw new Error(
    `Invalid version specifier: ${spec}. Use patch, minor, major, or x.y.z`,
  );
}

export function parseBumpArgs(argv) {
  let spec;
  let target = "all";
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      const value = arg.includes("=") ? arg.split("=", 2)[1] : argv[++i];
      if (!value || !VALID_TARGETS.has(value)) {
        throw new Error(
          `Invalid --target: ${value ?? "(missing)"}. Expected mcp, extension, or all`,
        );
      }
      target = value;
    } else if (arg === "-h" || arg === "--help") {
      return { help: true, spec: "", target, dryRun };
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!spec) {
      spec = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!spec) {
    throw new Error(
      "Usage: node scripts/bump-version.mjs <patch|minor|major|x.y.z> [--target mcp|extension|all] [--dry-run]",
    );
  }
  return { help: false, spec, target, dryRun };
}

export function runBumpVersion(
  argv,
  {
    rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  } = {},
) {
  const parsed = parseBumpArgs(argv);
  if (parsed.help) {
    return {
      help: true,
      changes: [],
    };
  }

  const targets = [];
  if (parsed.target === "mcp" || parsed.target === "all") {
    targets.push({
      name: "mcp",
      file: path.join(rootDir, "packages/mcp/package.json"),
    });
  }
  if (parsed.target === "extension" || parsed.target === "all") {
    targets.push({
      name: "extension",
      file: path.join(rootDir, "apps/extension/package.json"),
    });
  }

  const changes = [];
  for (const entry of targets) {
    const raw = readFileSync(entry.file, "utf8");
    const pkg = JSON.parse(raw);
    const from = String(pkg.version);
    const to = bumpSemver(from, parsed.spec);
    if (!parsed.dryRun) {
      pkg.version = to;
      writeFileSync(entry.file, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    }
    changes.push({
      target: entry.name,
      file: entry.file,
      from,
      to,
      dryRun: parsed.dryRun,
    });
  }
  return { help: false, changes };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
}

if (isMainModule()) {
  try {
    const result = runBumpVersion(process.argv.slice(2));
    if (result.help) {
      console.log(
        "Usage: node scripts/bump-version.mjs <patch|minor|major|x.y.z> [--target mcp|extension|all] [--dry-run]",
      );
      process.exit(0);
    }
    for (const change of result.changes) {
      const prefix = change.dryRun ? "[dry-run] " : "";
      console.log(
        `${prefix}${change.target}: ${change.from} -> ${change.to} (${change.file})`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
