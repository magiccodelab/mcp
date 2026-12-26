import { describe, expect, it } from "vitest";

import {
  CliUsageError,
  detectErrorOutputMode,
  parseBatchInput,
  parseCliArgv,
} from "@/cli/argv-parser";

describe("parseCliArgv", () => {
  it("parses global flags and preserves shell-tokenized argv for browser commands", async () => {
    const parsed = await parseCliArgv([
      "-s",
      "task-3",
      "--instance=instance-abc123",
      "--port",
      "9011",
      "--caps",
      "cdp",
      "--json",
      "eval",
      '() => ({ ok: true, text: "a b \\n c" })',
      "e5",
    ]);
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("unexpected kind");
    expect(parsed.options).toMatchObject({
      sessionId: "task-3",
      sessionExplicit: true,
      instanceId: "instance-abc123",
      port: 9011,
      capabilities: ["cdp"],
      json: true,
      bail: true,
    });
    expect(parsed.input).toEqual({
      kind: "argv",
      argv: ["eval", '() => ({ ok: true, text: "a b \\n c" })', "e5"],
    });
  });

  it("reads BROWSERMCP_SESSION and BROWSERMCP_INSTANCE env fallbacks when CLI flags are omitted", async () => {
    const parsed = await parseCliArgv(["goto", "https://example.com"], {
      env: {
        BROWSERMCP_SESSION: "task-7",
        BROWSERMCP_INSTANCE: "instance-env001",
      },
    });
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("unexpected kind");
    expect(parsed.options.sessionId).toBe("task-7");
    expect(parsed.options.sessionExplicit).toBe(false);
    expect(parsed.options.instanceId).toBe("instance-env001");
  });

  it("prefers CLI --session and --instance over environment variables", async () => {
    const parsed = await parseCliArgv(
      ["--session", "cli-1", "-i", "instance-cli999", "get", "title"],
      {
        env: {
          BROWSERMCP_SESSION: "env-1",
          BROWSERMCP_INSTANCE: "instance-env001",
        },
      },
    );
    expect(parsed.options.sessionId).toBe("cli-1");
    expect(parsed.options.sessionExplicit).toBe(true);
    expect(parsed.options.instanceId).toBe("instance-cli999");
  });

  it("does not confuse snapshot -i or tab new --instance with global instance flags", async () => {
    const snap = await parseCliArgv(["snapshot", "-i", "--json"]);
    expect(snap.kind).toBe("run");
    if (snap.kind !== "run") throw new Error("unexpected kind");
    expect(snap.options.instanceId).toBeUndefined();
    expect(snap.options.json).toBe(true);
    expect(snap.input).toEqual({ kind: "argv", argv: ["snapshot", "-i"] });

    const tab = await parseCliArgv([
      "tab",
      "new",
      "--instance",
      "instance-abc123",
      "https://example.com",
    ]);
    expect(tab.kind).toBe("run");
    if (tab.kind !== "run") throw new Error("unexpected kind");
    expect(tab.options.instanceId).toBeUndefined();
    expect(tab.input).toEqual({
      kind: "argv",
      argv: [
        "tab",
        "new",
        "--instance",
        "instance-abc123",
        "https://example.com",
      ],
    });
  });

  it("handles eval --stdin and eval - with optional target", async () => {
    const a = await parseCliArgv(["eval", "--stdin", "e4"], {
      readStdin: async () => "el => el.textContent\n",
    });
    expect(a).toMatchObject({
      kind: "run",
      input: {
        kind: "argv",
        argv: ["eval", "--", "el => el.textContent", "e4"],
      },
    });

    const b = await parseCliArgv(["eval", "-"], {
      readStdin: async () => "() => document.title\n",
    });
    expect(b).toMatchObject({
      kind: "run",
      input: {
        kind: "argv",
        argv: ["eval", "--", "() => document.title"],
      },
    });

    const leadingDash = await parseCliArgv(["eval", "--stdin", "--raw"], {
      readStdin: async () => "-document.links.length\n",
    });
    expect(leadingDash).toMatchObject({
      kind: "run",
      input: {
        kind: "argv",
        argv: ["eval", "--raw", "--", "-document.links.length"],
      },
    });

    await expect(
      parseCliArgv(["eval", "--stdin"], { readStdin: async () => "   \n" }),
    ).rejects.toThrow(CliUsageError);
  });

  it("parses positional batch command strings, ignoring comments and blank lines", async () => {
    const parsed = await parseCliArgv([
      "--keep-going",
      "batch",
      "goto https://example.com",
      "# comment\nsnapshot -i\n\nget title",
    ]);
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("unexpected kind");
    expect(parsed.options.bail).toBe(false);
    expect(parsed.input).toEqual({
      kind: "batch",
      steps: [
        { kind: "lines", input: "goto https://example.com" },
        { kind: "lines", input: "snapshot -i" },
        { kind: "lines", input: "get title" },
      ],
    });
  });

  it("parses batch --stdin JSON string[][] bypassing shell escaping, or DSL lines", async () => {
    const jsonBatch = await parseCliArgv(["batch", "--stdin", "--json"], {
      readStdin: async () =>
        `  [\n  ["goto", "https://example.com"],\n  ["eval", "() => ({ a: 'x', b: \\"y\\" })"]\n]`,
    });
    expect(jsonBatch.kind).toBe("run");
    if (jsonBatch.kind !== "run") throw new Error("unexpected kind");
    expect(jsonBatch.options.json).toBe(true);
    expect(jsonBatch.input).toEqual({
      kind: "batch",
      steps: [
        { kind: "argv", argv: ["goto", "https://example.com"] },
        { kind: "argv", argv: ["eval", "() => ({ a: 'x', b: \"y\" })"] },
      ],
    });

    const dslBatch = await parseCliArgv(["--stdin"], {
      readStdin: async () =>
        `# navigate and inspect\ngoto https://example.com\n\nsnapshot -i\n`,
    });
    expect(dslBatch.kind).toBe("run");
    if (dslBatch.kind !== "run") throw new Error("unexpected kind");
    expect(dslBatch.input).toEqual({
      kind: "batch",
      steps: [
        { kind: "lines", input: "goto https://example.com" },
        { kind: "lines", input: "snapshot -i" },
      ],
    });
  });

  it("throws CliUsageError (exit 2) for malformed batch JSON or invalid global flags", async () => {
    expect(() => parseBatchInput("[invalid json")).toThrow(CliUsageError);
    expect(() => parseBatchInput('["not-nested-array"]')).toThrow(
      CliUsageError,
    );
    expect(() => parseBatchInput("[]")).toThrow(CliUsageError);
    expect(() => parseBatchInput("# only comments\n\n")).toThrow(CliUsageError);

    await expect(parseCliArgv(["--port", "99999", "goto"])).rejects.toThrow(
      CliUsageError,
    );
    await expect(parseCliArgv(["--caps", "bogus", "goto"])).rejects.toThrow(
      CliUsageError,
    );
    await expect(parseCliArgv(["--unknown-flag"])).rejects.toThrow(
      CliUsageError,
    );
    await expect(parseCliArgv(["--session"])).rejects.toThrow(CliUsageError);
    await expect(parseCliArgv(["instance", "use"])).rejects.toThrow(
      CliUsageError,
    );
    await expect(parseCliArgv(["session", "bogus"])).rejects.toThrow(
      CliUsageError,
    );
    await expect(
      parseCliArgv(["batch", "--stdin", "goto https://a.com"], {
        readStdin: async () => "get title",
      }),
    ).rejects.toThrow(CliUsageError);
  });

  it("routes help, version, session, close, instance, browser, and mcp commands", async () => {
    expect(await parseCliArgv(["--help"])).toMatchObject({ kind: "help" });
    expect(await parseCliArgv(["click", "--help", "--json"])).toMatchObject({
      kind: "help",
      command: "click",
      options: { json: true },
    });
    expect(await parseCliArgv(["--version"])).toMatchObject({
      kind: "version",
    });
    expect(await parseCliArgv(["session", "new"])).toMatchObject({
      kind: "meta",
      command: "session",
      subcommand: "new",
    });
    expect(await parseCliArgv(["close", "--all"])).toMatchObject({
      kind: "meta",
      command: "close",
      subcommand: "close",
      args: ["--all"],
    });
    expect(
      await parseCliArgv(["browser", "use", "instance-abc123"]),
    ).toMatchObject({
      kind: "meta",
      command: "instance",
      subcommand: "use",
      args: ["instance-abc123"],
    });
    expect(
      await parseCliArgv(["mcp", "--caps", "cdp", "--instance", "instance-1"]),
    ).toMatchObject({
      kind: "mcp",
      options: { capabilities: ["cdp"], instanceId: "instance-1" },
    });
    expect(await parseCliArgv(["version", "--json"])).toMatchObject({
      kind: "meta",
      command: "version",
      subcommand: "version",
      options: { json: true },
    });
    expect(
      await parseCliArgv(["daemon", "restart", "--port", "9010", "--json"]),
    ).toMatchObject({
      kind: "meta",
      command: "daemon",
      subcommand: "restart",
      options: { port: 9010, json: true },
    });
    await expect(parseCliArgv(["daemon", "bogus"])).rejects.toThrow(
      CliUsageError,
    );
    await expect(
      parseCliArgv(["daemon", "stop", "--port", "9010", "--all"]),
    ).rejects.toThrow(CliUsageError);
    await expect(parseCliArgv(["version", "extra"])).rejects.toThrow(
      CliUsageError,
    );
  });

  it("parses status alias, doctor, --mode, extended screenshot/eval flags, and wait --quiet <ms>", async () => {
    expect(await parseCliArgv(["status", "--json"])).toMatchObject({
      kind: "meta",
      command: "daemon",
      subcommand: "status",
      options: { json: true },
    });
    expect(await parseCliArgv(["status", "--all"])).toMatchObject({
      kind: "meta",
      command: "daemon",
      subcommand: "status",
      args: ["--all"],
    });
    expect(
      await parseCliArgv(["doctor", "--max-events", "15", "--json"]),
    ).toMatchObject({
      kind: "meta",
      command: "doctor",
      subcommand: "doctor",
      args: ["--max-events", "15"],
      options: { json: true },
    });

    const shot = await parseCliArgv([
      "--mode",
      "auto",
      "screenshot",
      "#hero",
      "--full",
      "--path",
      "shot.png",
      "--format=webp",
      "--quality=90",
      "--scale",
      "1.5",
      "--max-side=2048",
      "--full-res",
      "--timeout=45000",
      "--no-settle",
      "--keep-sticky",
    ]);
    expect(shot.kind).toBe("run");
    if (shot.kind !== "run") throw new Error("unexpected");
    expect(shot.options.mode).toBe("auto");
    expect(shot.input).toEqual({
      kind: "argv",
      argv: [
        "screenshot",
        "#hero",
        "--full",
        "--path",
        "shot.png",
        "--format",
        "webp",
        "--quality",
        "90",
        "--scale",
        "1.5",
        "--max-side",
        "2048",
        "--full-res",
        "--timeout",
        "45000",
        "--no-settle",
        "--keep-sticky",
      ],
    });

    const evalIsolated = await parseCliArgv(
      ["eval", "--world", "isolated", "--stdin", "e4"],
      {
        env: { BROWSERMCP_MODE: "native" },
        readStdin: async () => "el => el.tagName\n",
      },
    );
    expect(evalIsolated).toMatchObject({
      kind: "run",
      options: { mode: "native" },
      input: {
        kind: "argv",
        argv: ["eval", "--world", "isolated", "--", "el => el.tagName", "e4"],
      },
    });

    // `wait --quiet 300` keeps `--quiet 300` for wait instead of eating it as global output --quiet
    const waitQuiet = await parseCliArgv(["wait", "--quiet", "300", "--json"]);
    expect(waitQuiet).toMatchObject({
      kind: "run",
      options: { quiet: false, json: true },
      input: { kind: "argv", argv: ["wait", "--quiet", "300"] },
    });

    await expect(
      parseCliArgv(["--mode", "invalid", "get", "title"]),
    ).rejects.toThrow(CliUsageError);
    await expect(parseCliArgv(["doctor", "extra"])).rejects.toThrow(
      CliUsageError,
    );
  });

  it("parses `instance default [<id|label> | --clear]` and `browser default` alias with validation", async () => {
    expect(await parseCliArgv(["instance", "default"])).toMatchObject({
      kind: "meta",
      command: "instance",
      subcommand: "default",
      args: [],
    });
    expect(
      await parseCliArgv(["browser", "default", "Work Chrome", "--json"]),
    ).toMatchObject({
      kind: "meta",
      command: "instance",
      subcommand: "default",
      args: ["Work Chrome"],
      options: { json: true },
    });
    expect(
      await parseCliArgv(["instance", "default", "--clear"]),
    ).toMatchObject({
      kind: "meta",
      command: "instance",
      subcommand: "default",
      args: ["--clear"],
    });

    await expect(
      parseCliArgv(["instance", "default", "instance-a", "--clear"]),
    ).rejects.toThrow(CliUsageError);
    await expect(
      parseCliArgv(["instance", "default", "a", "b"]),
    ).rejects.toThrow(CliUsageError);
    await expect(
      parseCliArgv(["instance", "default", "--bogus"]),
    ).rejects.toThrow(CliUsageError);
  });

  it("handles --full/--no-cap without eating screenshot --full, keeps -- literal in eval, and protects wait --quiet", async () => {
    const fullGet = await parseCliArgv(["get", "html", "--outer", "--full"]);
    expect(fullGet).toMatchObject({
      kind: "run",
      options: { full: true },
      input: { kind: "argv", argv: ["get", "html", "--outer"] },
    });

    const noCapEval = await parseCliArgv([
      "--no-cap",
      "eval",
      "() => document.body.innerHTML",
    ]);
    expect(noCapEval).toMatchObject({
      kind: "run",
      options: { full: true },
      input: { kind: "argv", argv: ["eval", "() => document.body.innerHTML"] },
    });

    const shotFull = await parseCliArgv(["screenshot", "--full"]);
    expect(shotFull).toMatchObject({
      kind: "run",
      options: { full: false },
      input: { kind: "argv", argv: ["screenshot", "--full"] },
    });

    const evalDoubleDash = await parseCliArgv(["eval", "--", "--max=123"]);
    expect(evalDoubleDash).toMatchObject({
      kind: "run",
      input: { kind: "argv", argv: ["eval", "--", "--max=123"] },
    });

    const waitBareQuiet = await parseCliArgv(["wait", "--quiet"]);
    expect(waitBareQuiet).toMatchObject({
      kind: "run",
      options: { quiet: false },
      input: { kind: "argv", argv: ["wait", "--quiet"] },
    });

    const findInteractive = await parseCliArgv(["find", "Save", "-i"]);
    expect(findInteractive).toMatchObject({
      kind: "run",
      options: { instanceId: undefined },
      input: { kind: "argv", argv: ["find", "Save", "-i"] },
    });

    const trailingInstance = await parseCliArgv([
      "eval",
      "() => 1",
      "-i",
      "instance-xyz",
    ]);
    expect(trailingInstance).toMatchObject({
      kind: "run",
      options: { instanceId: "instance-xyz" },
      input: { kind: "argv", argv: ["eval", "() => 1"] },
    });

    const doctorStrict = await parseCliArgv(["doctor", "--strict", "--json"]);
    expect(doctorStrict).toMatchObject({
      kind: "meta",
      command: "doctor",
      subcommand: "doctor",
      args: ["--strict"],
      options: { json: true },
    });
  });

  it("keeps multiline eval and cdp JSON intact in positional batch and ignores --json after --", async () => {
    const parsed = await parseCliArgv([
      "batch",
      `goto https://example.com\neval "() => {\n  return 1;\n}"\ncdp Network.enable {\n  "maxTotalBufferSize": 100\n}\nget title`,
    ]);
    expect(parsed.kind).toBe("run");
    if (parsed.kind !== "run") throw new Error("unexpected");
    expect(parsed.input).toEqual({
      kind: "batch",
      steps: [
        { kind: "lines", input: "goto https://example.com" },
        { kind: "lines", input: 'eval "() => {\n  return 1;\n}"' },
        {
          kind: "lines",
          input: 'cdp Network.enable {\n  "maxTotalBufferSize": 100\n}',
        },
        { kind: "lines", input: "get title" },
      ],
    });

    expect(detectErrorOutputMode(["eval", "--", "--json"])).toEqual({
      json: false,
      quiet: false,
    });
    expect(detectErrorOutputMode(["-s", "--json", "get", "title"])).toEqual({
      json: false,
      quiet: false,
    });
    expect(detectErrorOutputMode(["wait", "--quiet", "--json"])).toEqual({
      json: true,
      quiet: false,
    });
  });

  it("preserves multiline eval/cdp in batch --stdin, forwards --full before screenshot, and parses parallel/--tab/--window/doctor --fix", async () => {
    const stdinMulti = parseBatchInput(
      `goto https://example.com\neval "() => {\n  return 42;\n}"\ncdp Network.enable {\n  "maxTotalBufferSize": 100\n}`,
    );
    expect(stdinMulti).toEqual({
      kind: "batch",
      steps: [
        { kind: "lines", input: "goto https://example.com" },
        { kind: "lines", input: 'eval "() => {\n  return 42;\n}"' },
        {
          kind: "lines",
          input: 'cdp Network.enable {\n  "maxTotalBufferSize": 100\n}',
        },
      ],
    });

    const leadingFullShot = await parseCliArgv(["--full", "screenshot"]);
    expect(leadingFullShot).toMatchObject({
      kind: "run",
      options: { full: false },
      input: { kind: "argv", argv: ["screenshot", "--full"] },
    });

    const parallelRun = await parseCliArgv([
      "parallel",
      "--concurrency",
      "6",
      'eval --tab 101 "() => 1"',
      'eval --tab 102 "() => 2"',
    ]);
    expect(parallelRun).toMatchObject({
      kind: "run",
      options: { parallel: true, concurrency: 6 },
      input: {
        kind: "batch",
        steps: [
          { kind: "lines", input: 'eval --tab 101 "() => 1"' },
          { kind: "lines", input: 'eval --tab 102 "() => 2"' },
        ],
      },
    });

    const tabListFiltered = await parseCliArgv([
      "tab",
      "list",
      "--instance",
      "instance-a",
      "--window",
      "5",
      "--session",
      "task-2",
      "--yours",
    ]);
    expect(tabListFiltered.kind).toBe("run");
    expect(tabListFiltered.options.instanceId).toBeUndefined();
    expect(tabListFiltered.options.windowId).toBeUndefined();
    expect(tabListFiltered.options.sessionId).toBeUndefined();
    expect(tabListFiltered).toMatchObject({
      kind: "run",
      input: {
        kind: "argv",
        argv: [
          "tab",
          "list",
          "--instance",
          "instance-a",
          "--window",
          "5",
          "--session",
          "task-2",
          "--yours",
        ],
      },
    });

    const docFix = await parseCliArgv(["doctor", "--fix", "--json"]);
    expect(docFix).toMatchObject({
      kind: "meta",
      command: "doctor",
      subcommand: "doctor",
      args: ["--fix"],
      options: { json: true },
    });

    const sessGc = await parseCliArgv(["session", "gc"]);
    expect(sessGc).toMatchObject({
      kind: "run",
      input: { kind: "argv", argv: ["session", "gc"] },
    });
  });
});
