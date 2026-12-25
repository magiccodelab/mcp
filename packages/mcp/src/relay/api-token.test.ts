import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  API_TOKEN_ENV,
  ApiTokenStore,
  extractBearerToken,
  generateApiToken,
  loadOrCreateApiToken,
  readPersistedApiToken,
  rotateApiToken,
  safeTokenEqual,
} from "@/relay/api-token";

describe("api-token", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "browsermcp-api-token-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("generates 32-byte (64-hex-char) random tokens", () => {
    const a = generateApiToken();
    const b = generateApiToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("creates and persists a 0600 api-token file when BROWSERMCP_API_TOKEN is unset", () => {
    const first = loadOrCreateApiToken(home, {});
    expect(first.source).toBe("file");
    expect(first.path).toBe(path.join(home, "api-token"));
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(readPersistedApiToken(home)).toBe(first.token);

    if (process.platform !== "win32") {
      expect(statSync(first.path!).mode & 0o777).toBe(0o600);
    }

    const second = loadOrCreateApiToken(home, {});
    expect(second.token).toBe(first.token);
  });

  it("prefers BROWSERMCP_API_TOKEN env var over disk file", () => {
    const env = { [API_TOKEN_ENV]: "  my-static-secret-token  " };
    const loaded = loadOrCreateApiToken(home, env);
    expect(loaded).toEqual({
      token: "my-static-secret-token",
      source: "env",
    });
    expect(readPersistedApiToken(home)).toBeNull();
  });

  it("rotates the persisted file token atomically and live-reloads in ApiTokenStore", () => {
    const store = new ApiTokenStore(home, "daemon-session-token", {});
    const initial = store.activeInfo.token;
    expect(store.verify(initial)).toBe(true);
    expect(store.verify("daemon-session-token")).toBe(true);
    expect(store.verify("wrong-token")).toBe(false);
    expect(store.verify("")).toBe(false);

    const rotated = rotateApiToken(home, {});
    expect(rotated.token).toMatch(/^[0-9a-f]{64}$/);
    expect(rotated.token).not.toBe(initial);
    expect(rotated.envOverride).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(rotated.path).mode & 0o777).toBe(0o600);
    }

    // Store immediately picks up rotation without restarting daemon
    expect(store.verify(initial)).toBe(false);
    expect(store.verify(rotated.token)).toBe(true);
    expect(store.verify("daemon-session-token")).toBe(true);
  });

  it("extracts Bearer tokens and compares in constant time", () => {
    expect(extractBearerToken("Bearer abc123")).toBe("abc123");
    expect(extractBearerToken("bearer   xyz-789  ")).toBe("xyz-789");
    expect(extractBearerToken("Basic dXNlcjpwYXNz")).toBeNull();
    expect(extractBearerToken("Bearer   ")).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();

    expect(safeTokenEqual("same", "same")).toBe(true);
    expect(safeTokenEqual("same", "different-length")).toBe(false);
    expect(safeTokenEqual("", "")).toBe(false);
  });
});
