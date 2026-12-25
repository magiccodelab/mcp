/** Runs the engine against `LaunchedBackend` and the fixture pages, for tests and the eval */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createCommandEngine } from "@/commands/engine";
import { serveFixtures } from "@/commands/testing/fixtures";
import {
  LaunchedBackend,
  type LaunchOptions,
} from "@/commands/testing/launched-backend";
import type {
  Capability,
  CommandEngine,
  CommandInput,
  SessionIO,
  SessionKind,
} from "@/contracts";

/** File access like the thin process's, with relative paths resolved against one root directory */
export function rootedIO(root: string): SessionIO {
  const resolve = (file: string) => path.resolve(root, file);
  return {
    async readFile(file) {
      const full = resolve(file);
      return {
        name: path.basename(full),
        mimeType: "text/plain",
        buffer: readFileSync(full),
      };
    },
    async writeFile(file, data, options) {
      const full = resolve(file);
      writeFileSync(full, data, { flag: options?.exclusive ? "wx" : "w" });
      return full;
    },
  };
}

export type Harness = Awaited<ReturnType<typeof startHarness>>;

export async function startHarness(
  options: LaunchOptions & { idleReleaseMs?: number } = {},
) {
  const [backend, fixtures] = await Promise.all([
    LaunchedBackend.launch(options),
    serveFixtures(),
  ]);
  const engine = createCommandEngine({
    backend,
    idleReleaseMs: options.idleReleaseMs,
  });
  const root = mkdtempSync(path.join(tmpdir(), "browsermcp-root-"));
  let sessions = 0;

  function openSession(
    sessionId?: string,
    capabilities: Capability[] = [],
    sessionOptions?: {
      kind?: SessionKind;
      persistent?: boolean;
      instanceId?: string;
    },
  ): string {
    const id =
      sessionId && sessionId !== "test-app" ? sessionId : `task-${++sessions}`;
    engine.openSession({
      id,
      group: { id, name: id },
      kind: sessionOptions?.kind ?? "mcp",
      persistent: sessionOptions?.persistent ?? false,
      capabilities,
      ...(sessionOptions?.instanceId
        ? { instanceId: sessionOptions.instanceId }
        : {}),
      io: rootedIO(root),
    });
    return id;
  }

  async function call(session: string, commands: string | string[]) {
    const result = await engine.callTool(session, "browser", { commands });
    const text = result.content
      .filter((item) => item.type === "text")
      .map((item) => (item as { text: string }).text)
      .join("\n");
    return { text, result, isError: !!result.isError };
  }

  async function cli(
    session: string,
    commands: CommandInput,
    opts?: { bail?: boolean; instanceId?: string },
  ) {
    return engine.runCommands(session, commands, opts);
  }

  return {
    backend,
    fixtures,
    engine,
    root,
    openSession,
    call,
    cli,
    /** Runs commands in a session and returns the text */
    async run(session: string, commands: string | string[]) {
      return (await call(session, commands)).text;
    },
    async close() {
      (engine as CommandEngine & { dispose?: () => void }).dispose?.();
      await Promise.all([backend.close(), fixtures.close()]);
    },
  };
}
