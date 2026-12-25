import { randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { apiTokenPath, ensureHome } from "@/daemon/paths";

export const API_TOKEN_ENV = "BROWSERMCP_API_TOKEN";

export type ApiTokenInfo = {
  token: string;
  source: "env" | "file";
  path?: string;
};

export type RotateApiTokenResult = {
  token: string;
  path: string;
  /** True when `BROWSERMCP_API_TOKEN` is currently set in the environment and overrides the file */
  envOverride: boolean;
};

/** Generates a 32-byte (64-hex-character) cryptographically random API token */
export function generateApiToken(): string {
  return randomBytes(32).toString("hex");
}

/** Reads the persisted API token from `<home>/api-token`, or null if absent/empty */
export function readPersistedApiToken(home: string): string | null {
  try {
    const token = readFileSync(apiTokenPath(home), "utf8").trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * Loads the persistent Open API token:
 * 1. `BROWSERMCP_API_TOKEN` environment variable when set and non-empty.
 * 2. `<home>/api-token` (0600), atomically created on first access so concurrent starts agree on one token.
 */
export function loadOrCreateApiToken(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): ApiTokenInfo {
  const fromEnv = env[API_TOKEN_ENV]?.trim();
  if (fromEnv) {
    return { token: fromEnv, source: "env" };
  }
  const file = apiTokenPath(home);
  const existing = readPersistedApiToken(home);
  if (existing) {
    enforceMode(file);
    return { token: existing, source: "file", path: file };
  }
  ensureHome(home);
  const token = createPersistedToken(file);
  return { token, source: "file", path: file };
}

/** Atomically replaces `<home>/api-token` (0600) with a freshly generated token */
export function rotateApiToken(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): RotateApiTokenResult {
  ensureHome(home);
  const file = apiTokenPath(home);
  const token = generateApiToken();
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${token}\n`, { mode: 0o600, flag: "wx" });
  try {
    enforceMode(temp);
    renameSync(temp, file);
    enforceMode(file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return {
    token,
    path: file,
    envOverride: Boolean(env[API_TOKEN_ENV]?.trim()),
  };
}

function createPersistedToken(file: string): string {
  const token = generateApiToken();
  const content = `${token}\n`;
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
  try {
    enforceMode(temp);
    try {
      linkSync(temp, file);
      enforceMode(file);
      return token;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        writeFileSync(file, content, { mode: 0o600, flag: "wx" });
        enforceMode(file);
        return token;
      }
    }
    try {
      const existing = readFileSync(file, "utf8").trim();
      if (existing) {
        enforceMode(file);
        return existing;
      }
    } catch {
      // Fall through to replace unreadable/empty file
    }
    renameSync(temp, file);
    enforceMode(file);
    try {
      return readFileSync(file, "utf8").trim() || token;
    } catch {
      return token;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

function enforceMode(file: string): void {
  if (process.platform !== "win32") {
    try {
      chmodSync(file, 0o600);
    } catch {
      // Ignore permission errors on read-only filesystems
    }
  }
}
