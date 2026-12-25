import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  RELAY_PRODUCT,
  RelayPaths,
  type RelayStatus,
} from "@browsermcp/protocol";

import type { DaemonInfo } from "@/contracts";
import { RELAY_HOST } from "@/relay/constants";
import type { Logger } from "@/utils/log";

const TRANSIENT_HTTP_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
]);

const STARTING_FILE_PATTERN = /^daemon(?:-\d+)?\.starting\.json$/;

export function readDaemonInfo(file: string): DaemonInfo | null {
  try {
    const info = JSON.parse(readFileSync(file, "utf8")) as DaemonInfo;
    return typeof info.port === "number" && typeof info.token === "string"
      ? info
      : null;
  } catch {
    return null;
  }
}

/** Writes `daemon.json` (0600) atomically, so a thin process never reads half of it */
export function writeDaemonInfo(file: string, info: DaemonInfo) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(info, null, 2), { mode: 0o600 });
  renameSync(temp, file);
}

/** Removes `daemon.json` if it still names this process (a newer daemon may have replaced it) */
export function removeDaemonInfo(file: string, pid = process.pid) {
  if (readDaemonInfo(file)?.pid === pid) {
    rmSync(file, { force: true });
  }
}

/** Whether a local OS process with `pid` currently exists (`EPERM` still means alive) */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Removes zombie `daemon*.starting.json` files whose creator PID no longer exists (or whose JSON is unreadable) */
export function cleanupStaleStartingFiles(
  home: string,
  log?: Logger,
): string[] {
  if (!existsSync(home)) {
    return [];
  }
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return [];
  }
  for (const name of names) {
    if (!STARTING_FILE_PATTERN.test(name)) {
      continue;
    }
    const file = path.join(home, name);
    let pid: number | undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        pid?: unknown;
      };
      if (typeof parsed.pid === "number") {
        pid = parsed.pid;
      }
    } catch {
      pid = undefined;
    }
    if (pid === undefined || !isProcessAlive(pid)) {
      rmSync(file, { force: true });
      removed.push(file);
      log?.(
        `Removed stale starting file ${name}${pid !== undefined ? ` (dead pid ${pid})` : ""}`,
      );
    }
  }
  return removed;
}

/** Whether a fetch error is a transient loopback socket failure (`ECONNRESET` / `ECONNREFUSED`) worth briefly retrying */
export function isTransientLocalHttpError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as { code?: unknown; cause?: unknown };
  if (typeof err.code === "string" && TRANSIENT_HTTP_CODES.has(err.code)) {
    return true;
  }
  if (err.cause && typeof err.cause === "object") {
    const causeCode = (err.cause as { code?: unknown }).code;
    if (typeof causeCode === "string" && TRANSIENT_HTTP_CODES.has(causeCode)) {
      return true;
    }
  }
  return false;
}

/** `GET /browsermcp/status`, retrying transient `ECONNRESET`/`ECONNREFUSED` up to 3 attempts within `timeoutMs` */
export async function fetchStatus(
  port: number,
  timeoutMs = 1000,
  options: { retries?: number } = {},
): Promise<RelayStatus | null> {
  const maxAttempts = Math.max(1, 1 + (options.retries ?? 2));
  const deadline = Date.now() + timeoutMs;
  const backoffsMs = [40, 100];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return null;
    }
    try {
      const response = await fetch(
        `http://${RELAY_HOST}:${port}${RelayPaths.status}`,
        { signal: AbortSignal.timeout(remaining) },
      );
      if (!response.ok) {
        return null;
      }
      const status = (await response.json()) as RelayStatus;
      return status.product === RELAY_PRODUCT ? status : null;
    } catch (error) {
      if (attempt + 1 >= maxAttempts || !isTransientLocalHttpError(error)) {
        return null;
      }
      const waitMs = Math.min(
        backoffsMs[attempt] ?? 100,
        deadline - Date.now() - 20,
      );
      if (waitMs <= 0) {
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  return null;
}
