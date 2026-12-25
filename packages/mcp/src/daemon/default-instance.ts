import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import type { DefaultInstanceUpdatedBy } from "@/contracts";

export type PersistedDefaultInstance = {
  instanceId: string | null;
  browserName?: string | null;
  updatedAt?: number;
  updatedBy?: DefaultInstanceUpdatedBy;
};

const VALID_UPDATED_BY = new Set<DefaultInstanceUpdatedBy>([
  "extension",
  "cli",
  "mcp",
  "api",
]);

/** Reads `~/.browsermcp/default-instance.json`, returning null if missing or malformed */
export function readDefaultInstance(
  file: string,
): PersistedDefaultInstance | null {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const instanceId = raw.instanceId;
    if (instanceId !== null && typeof instanceId !== "string") {
      return null;
    }
    const normalizedId =
      typeof instanceId === "string" ? instanceId.trim() || null : null;
    const browserName =
      raw.browserName === null || typeof raw.browserName === "string"
        ? raw.browserName
        : undefined;
    const updatedAt =
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : undefined;
    const updatedBy =
      typeof raw.updatedBy === "string" &&
      VALID_UPDATED_BY.has(raw.updatedBy as DefaultInstanceUpdatedBy)
        ? (raw.updatedBy as DefaultInstanceUpdatedBy)
        : undefined;
    return {
      instanceId: normalizedId,
      ...(browserName !== undefined ? { browserName } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(updatedBy !== undefined ? { updatedBy } : {}),
    };
  } catch {
    return null;
  }
}

/** Atomically writes `~/.browsermcp/default-instance.json` with mode 0600 */
export function writeDefaultInstance(
  file: string,
  record: PersistedDefaultInstance,
): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload: PersistedDefaultInstance = {
    instanceId: record.instanceId,
    ...(record.browserName !== undefined
      ? { browserName: record.browserName }
      : {}),
    ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
    ...(record.updatedBy !== undefined ? { updatedBy: record.updatedBy } : {}),
  };
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  try {
    if (process.platform !== "win32") {
      chmodSync(temp, 0o600);
    }
    renameSync(temp, file);
    if (process.platform !== "win32") {
      chmodSync(file, 0o600);
    }
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
