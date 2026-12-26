import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { RELAY_PORTS } from "@browsermcp/protocol";

/** The canonical default relay port (`9010`). Default, `--port 9010`, and `BROWSERMCP_PORT=9010` all share `daemon.json`. */
export const DEFAULT_RELAY_PORT = RELAY_PORTS[0];

/** Whether `port` maps to the shared default daemon files (`daemon.json`, `daemon.starting.json`, `daemon.log`). */
export function isDefaultRelayPort(port?: number): boolean {
  return port === undefined || port === DEFAULT_RELAY_PORT;
}

/** `~/.browsermcp`, or `BROWSER_MCP_HOME` (tests use a temp directory, so they never touch the user's daemon) */
export function browserMcpHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BROWSER_MCP_HOME || path.join(homedir(), ".browsermcp");
}

/** Creates the directory (0700) if needed */
export function ensureHome(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(home, 0o700);
  }
}

/** `daemon.json` for default/9010, or `daemon-<port>.json` for a non-default `--port` */
export function daemonInfoPath(home: string, port?: number): string {
  return path.join(
    home,
    isDefaultRelayPort(port) ? "daemon.json" : `daemon-${port}.json`,
  );
}

/** Legacy path written by pre-2.7 versions invoked with explicit `--port 9010` */
export function legacyDefaultDaemonInfoPath(home: string): string {
  return path.join(home, `daemon-${DEFAULT_RELAY_PORT}.json`);
}

/** Written by a thin process that starts or replaces the daemon, with its version, so older thin processes wait for that daemon instead of starting an old one */
export function daemonStartingPath(home: string, port?: number): string {
  return path.join(
    home,
    isDefaultRelayPort(port)
      ? "daemon.starting.json"
      : `daemon-${port}.starting.json`,
  );
}

/** Exclusive (`O_EXCL`) cold-start lock acquired by one client before spawning a daemon, preventing concurrent cold-start split-brain storms */
export function daemonStartLockPath(home: string, port?: number): string {
  return path.join(
    home,
    isDefaultRelayPort(port)
      ? "daemon.start.lock"
      : `daemon-${port}.start.lock`,
  );
}

export function daemonLogPath(home: string, port?: number): string {
  return path.join(
    home,
    isDefaultRelayPort(port) ? "daemon.log" : `daemon-${port}.log`,
  );
}

export function identityPath(home: string): string {
  return path.join(home, "identity.json");
}

/** Persistent global unique default browser instance (`~/.browsermcp/default-instance.json`, 0600) */
export function defaultInstancePath(home: string): string {
  return path.join(home, "default-instance.json");
}

/** Persistent Open API bearer token (`~/.browsermcp/api-token`, 0600) */
export function apiTokenPath(home: string): string {
  return path.join(home, "api-token");
}

/** `dev-extension-ids`: extension IDs of dev builds, one per line, which the daemon allows on `/extension` as they connect (a build tool can append its ID here instead of the AI app's MCP config being edited) */
export function devExtensionIdsPath(home: string): string {
  return path.join(home, "dev-extension-ids");
}
