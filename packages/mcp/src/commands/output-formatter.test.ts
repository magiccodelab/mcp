import { describe, expect, it } from "vitest";

import {
  errorOutcome,
  formatCliResult,
  formatMcpResult,
  type RunOutcome,
} from "@/commands/output-formatter";

describe("output-formatter", () => {
  it("formats successful outcomes for MCP and CLI with exitCode 0", () => {
    const outcome: RunOutcome = {
      ok: true,
      exitCode: 0,
      sessionId: "task-1",
      instanceId: "instance-abc123",
      steps: [
        {
          step: 1,
          command: "goto https://example.com",
          ok: true,
          printed: [],
          notes: [],
        },
        {
          step: 2,
          command: "get title",
          ok: true,
          printed: ["Example Domain"],
          notes: [],
        },
      ],
      totalSteps: 2,
      startPage: null,
      endPage: {
        tabId: 1,
        url: "https://example.com/",
        title: "Example Domain",
      },
      pausedNotice: null,
      images: [],
    };

    const mcp = formatMcpResult(outcome);
    expect(mcp.isError).toBeUndefined();
    expect((mcp.content[0] as { text: string }).text).toBe(
      `✓ goto https://example.com\n✓ get title\nExample Domain\nPage: https://example.com/ — "Example Domain"`,
    );

    const cli = formatCliResult(outcome);
    expect(cli).toEqual({
      ok: true,
      sessionId: "task-1",
      instanceId: "instance-abc123",
      steps: [
        { step: 1, command: "goto https://example.com", ok: true },
        { step: 2, command: "get title", ok: true, output: "Example Domain" },
      ],
      page: { tabId: 1, url: "https://example.com/", title: "Example Domain" },
      exitCode: 0,
    });
  });

  it("preserves exitCode 1 for runtime failures and exitCode 2 for syntax/usage errors", () => {
    const runtimeErr = errorOutcome("task-1", "Paused", 1, "instance-abc123");
    expect(formatCliResult(runtimeErr).exitCode).toBe(1);
    expect(formatMcpResult(runtimeErr).isError).toBe(true);

    const syntaxErr = errorOutcome("task-1", "Unknown command", 2, undefined, [
      {
        step: 1,
        command: "bogus",
        ok: false,
        printed: [],
        notes: [],
        error: "Unknown command bogus",
      },
    ]);
    const cliSyntax = formatCliResult(syntaxErr);
    expect(cliSyntax.ok).toBe(false);
    expect(cliSyntax.exitCode).toBe(2);
    expect(cliSyntax.error).toBe("Unknown command");
    expect(cliSyntax.steps).toHaveLength(1);
  });

  it("preserves file export and truncation metadata in CliStepResult", () => {
    const outcome: RunOutcome = {
      ok: true,
      exitCode: 0,
      sessionId: "task-1",
      steps: [
        {
          step: 1,
          command: "get html --outer --path page.html",
          ok: true,
          printed: ["Saved 100028 bytes to /tmp/page.html"],
          notes: [],
          savedPath: "/tmp/page.html",
          bytes: 100028,
          truncated: false,
          totalChars: 100028,
          itemCount: 1,
        },
      ],
      totalSteps: 1,
      startPage: null,
      endPage: null,
      pausedNotice: null,
      images: [],
    };
    const cli = formatCliResult(outcome);
    expect(cli.steps[0]).toMatchObject({
      savedPath: "/tmp/page.html",
      bytes: 100028,
      truncated: false,
      totalChars: 100028,
      itemCount: 1,
    });
  });

  it("mentions --max all, --path and --save when MCP response hits RESPONSE_CAP", () => {
    const outcome: RunOutcome = {
      ok: true,
      exitCode: 0,
      sessionId: "task-1",
      steps: [
        {
          step: 1,
          command: "get text",
          ok: true,
          printed: ["a".repeat(90_000)],
          notes: [],
        },
      ],
      totalSteps: 1,
      startPage: null,
      endPage: null,
      pausedNotice: null,
      images: [],
    };
    const mcp = formatMcpResult(outcome);
    const text = (mcp.content[0] as { text: string }).text;
    expect(text).toContain("--max all");
    expect(text).toContain("--path <file>");
    expect(text).toContain("--save");
  });
});
