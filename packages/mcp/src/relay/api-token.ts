import { createHash, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";

import {
  API_TOKEN_ENV,
  type ApiTokenInfo,
  type RotateApiTokenResult,
  generateApiToken,
  loadOrCreateApiToken,
  readPersistedApiToken,
  rotateApiToken,
} from "@/daemon/api-token";
import { apiTokenPath } from "@/daemon/paths";

export {
  API_TOKEN_ENV,
  type ApiTokenInfo,
  type RotateApiTokenResult,
  generateApiToken,
  loadOrCreateApiToken,
  readPersistedApiToken,
  rotateApiToken,
};

/** Constant-time string comparison using SHA-256 digests so unequal lengths never leak timing */
export function safeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) {
    return false;
  }
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right);
}

/** Extracts the bearer token from an `Authorization: Bearer <token>` header, or null */
export function extractBearerToken(
  authorization: string | string[] | undefined,
): string | null {
  const raw = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!raw) {
    return null;
  }
  const match = raw.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return null;
  }
  const token = match[1]!.trim();
  return token.length > 0 ? token : null;
}

/**
 * Verifies bearer tokens against the daemon's active persistent API token
 * (`BROWSERMCP_API_TOKEN` env var or `<home>/api-token`, reloaded transparently on rotation)
 * as well as the current daemon session token from `daemon.json`.
 */
export class ApiTokenStore {
  private readonly file: string;
  private cachedToken: string;
  private cachedStamp = "";
  private readonly envToken: string | null;

  constructor(
    private readonly home: string,
    private readonly daemonToken: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.file = apiTokenPath(home);
    const loaded = loadOrCreateApiToken(home, env);
    this.envToken = loaded.source === "env" ? loaded.token : null;
    this.cachedToken = loaded.token;
    if (loaded.source === "file") {
      this.cachedStamp = readFileStamp(this.file);
    }
  }

  /** Returns the currently active persistent token metadata */
  get activeInfo(): ApiTokenInfo {
    if (this.envToken) {
      return { token: this.envToken, source: "env" };
    }
    const token = this.refreshFileToken();
    return { token, source: "file", path: this.file };
  }

  /** Constant-time verification accepting either the persistent API token or `daemon.json`'s token */
  verify(candidate: string | null | undefined): boolean {
    if (!candidate) {
      return false;
    }
    const persistent = this.envToken ?? this.refreshFileToken();
    return (
      safeTokenEqual(candidate, persistent) ||
      safeTokenEqual(candidate, this.daemonToken)
    );
  }

  private refreshFileToken(): string {
    const stamp = readFileStamp(this.file);
    if (stamp && stamp !== this.cachedStamp) {
      const disk = readPersistedApiToken(this.home);
      if (disk) {
        this.cachedToken = disk;
        this.cachedStamp = stamp;
      }
    }
    return this.cachedToken;
  }
}

function readFileStamp(file: string): string {
  try {
    const st = statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}
