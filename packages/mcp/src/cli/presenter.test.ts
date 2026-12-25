import { describe, expect, it } from "vitest";

import {
  formatDefaultInstance,
  formatInstanceList,
  formatSessionInfo,
  formatSessionList,
  presentError,
  presentRunResult,
} from "@/cli/presenter";
import type { CliRunResult } from "@/contracts";

describe("CLI presenter", () => {
  const okResult: CliRunResult = {
    ok: true,
    sessionId: "task-2",
    instanceId: "instance-abc123",
    steps: [
      {
        step: 1,
        command: "goto https://example.com",
        ok: true,
        notes: ["tab 10"],
      },
      { step: 2, command: "get title", ok: true, output: "Example Domain" },
    ],
    page: { tabId: 10, url: "https://example.com/", title: "Example Domain" },
    exitCode: 0,
  };

  const failResult: CliRunResult = {
    ok: false,
    sessionId: "task-2",
    steps: [
      { step: 1, command: "goto https://example.com", ok: true },
      {
        step: 2,
        command: "click e99",
        ok: false,
        error: "Ref e99 not found",
      },
    ],
    error: "Ref e99 not found",
    exitCode: 1,
  };

  it("renders compact deterministic text output with exit code 0", () => {
    const out = presentRunResult(okResult, "text");
    expect(out.exitCode).toBe(0);
    expect(out.stderr).toBe("");
    expect(out.stdout).toBe(
      [
        "✓ goto https://example.com — tab 10",
        "✓ get title",
        "Example Domain",
        "Page: Example Domain — https://example.com/ (tab 10)",
      ].join("\n"),
    );
  });

  it("renders only step outputs in --quiet mode and keeps errors on stderr", () => {
    expect(presentRunResult(okResult, "quiet")).toEqual({
      stdout: "Example Domain",
      stderr: "",
      exitCode: 0,
    });
    expect(presentRunResult(failResult, "quiet")).toEqual({
      stdout: "",
      stderr: "✗ Ref e99 not found",
      exitCode: 1,
    });
  });

  it("renders compact single-line JSON in --json mode with exact exit codes", () => {
    const outOk = presentRunResult(okResult, "json");
    expect(outOk.exitCode).toBe(0);
    expect(outOk.stderr).toBe("");
    expect(outOk.stdout).not.toContain("\n");
    expect(JSON.parse(outOk.stdout)).toEqual(okResult);

    const outFail = presentRunResult(failResult, "json");
    expect(outFail.exitCode).toBe(1);
    expect(JSON.parse(outFail.stdout)).toEqual(failResult);

    const err2 = presentError("Invalid flag", 2, "json");
    expect(err2.exitCode).toBe(2);
    expect(JSON.parse(err2.stdout)).toEqual({
      ok: false,
      steps: [],
      error: "Invalid flag",
      exitCode: 2,
    });
  });

  it("renders failing step details on stderr without duplicating identical result.error", () => {
    const out = presentRunResult(failResult, "text");
    expect(out.exitCode).toBe(1);
    expect(out.stdout).toBe("✓ goto https://example.com");
    expect(out.stderr).toBe("✗ click e99\n  Ref e99 not found");
  });

  it("formats session list, session info, and instance list cleanly", () => {
    expect(formatSessionList([], "default")).toBe("(no active sessions)");
    expect(
      formatSessionList(
        [
          {
            id: "task-1",
            name: "task-1",
            kind: "cli",
            persistent: true,
            instanceId: "instance-abc123",
            currentTabId: 12,
            tabs: [{ tabId: 12, origin: "ai" }],
            lastCallAt: 1000,
            createdAt: 500,
            idleMs: 2500,
          },
        ],
        "task-1",
      ),
    ).toContain(
      "* task-1  [cli,persistent]  instance=instance-abc123  tabs=1  idle=3s",
    );

    expect(
      formatSessionInfo({
        id: "task-1",
        name: "task-1",
        kind: "cli",
        persistent: true,
        instanceId: "instance-abc123",
        currentTabId: 12,
        tabs: [
          { tabId: 12, origin: "ai" },
          { tabId: 15, origin: "user" },
        ],
        lastCallAt: 1000,
        createdAt: 500,
        idleMs: 0,
      }),
    ).toContain("Tabs (2): 12:ai, 15:user");

    expect(formatInstanceList([])).toContain("No browser connected");
    expect(
      formatInstanceList([
        {
          id: "b1",
          instanceId: "instance-abc123",
          label: "Work Chrome",
          connected: true,
          pairing: "paired",
          paused: false,
          tabs: 3,
          connectedAt: 1000,
          usable: true,
          default: true,
        },
      ]),
    ).toBe('* instance-abc123  "Work Chrome"  ready  tabs=3');
  });

  it("highlights ★ default, ● current, offline default fallback notes, and run instance context", () => {
    const listText = formatInstanceList(
      [
        {
          id: "b1",
          instanceId: "instance-a",
          label: "Personal",
          connected: true,
          pairing: "paired",
          paused: false,
          tabs: 2,
          connectedAt: 1000,
          usable: true,
          default: true,
          isDefault: true,
        },
        {
          id: "b2",
          instanceId: "instance-b",
          label: "Work",
          connected: true,
          pairing: "paired",
          paused: false,
          tabs: 4,
          connectedAt: 1001,
          usable: true,
          default: false,
          isDefault: false,
        },
      ],
      {
        currentInstanceId: "instance-b",
        defaultInstance: {
          instanceId: "instance-a",
          browserName: "Personal",
          online: true,
        },
      },
    );
    expect(listText).toContain(
      '★ instance-a  "Personal"  ready  tabs=2  [★ default]',
    );
    expect(listText).toContain(
      '● instance-b  "Work"  ready  tabs=4  [● current]',
    );

    const offlineList = formatInstanceList(
      [
        {
          id: "b2",
          instanceId: "instance-b",
          label: "Work",
          connected: true,
          pairing: "paired",
          paused: false,
          tabs: 1,
          connectedAt: 1001,
          usable: true,
          default: true,
          isDefault: false,
        },
      ],
      {
        defaultInstance: {
          instanceId: "instance-a",
          browserName: "Personal",
          online: false,
        },
      },
    );
    expect(offlineList).toContain(
      "Note: global default instance-a (Personal) is offline; falling back to instance-b (Work).",
    );

    expect(
      formatDefaultInstance(
        {
          instanceId: "instance-a",
          browserName: "Personal",
          online: false,
          updatedBy: "cli",
        },
        [
          {
            id: "b2",
            instanceId: "instance-b",
            label: "Work",
            connected: true,
            pairing: "paired",
            paused: false,
            tabs: 1,
            connectedAt: 1001,
            usable: true,
            default: true,
          },
        ],
      ),
    ).toContain("new sessions fall back to instance-b (Work)");

    expect(formatDefaultInstance({ instanceId: null })).toContain(
      "Global default: (none)",
    );

    const withInstance = presentRunResult(
      {
        ...okResult,
        instanceLabel: "Work Chrome",
        instanceSource: "default",
      },
      "text",
    );
    expect(withInstance.stdout).toContain(
      "Instance: instance-abc123 (Work Chrome) [default]",
    );
  });

  it("preserves file export & truncation metadata in json, quiet, and text modes", () => {
    const exported: CliRunResult = {
      ok: true,
      sessionId: "task-2",
      steps: [
        {
          step: 1,
          command: "get html --outer --path page.html",
          ok: true,
          savedPath: "/tmp/page.html",
          bytes: 1300000,
          itemCount: 1,
        },
        {
          step: 2,
          command: "get text",
          ok: true,
          output: "hello...",
          truncated: true,
          totalChars: 25000,
        },
      ],
      pausedNotice: "The user paused Browser MCP.",
      images: [{ mimeType: "image/png", data: "abc" }],
      exitCode: 0,
    };

    const jsonOut = presentRunResult(exported, "json");
    expect(JSON.parse(jsonOut.stdout)).toEqual(exported);
    expect(jsonOut.stderr).toBe("");

    const quietOut = presentRunResult(exported, "quiet");
    expect(quietOut.stdout).toBe("/tmp/page.html\nhello...");
    expect(quietOut.stderr).toContain("truncated (total 25000 chars)");
    expect(quietOut.stderr).toContain("paused Browser MCP");
    expect(quietOut.stderr).toContain("[image image/png");

    const textOut = presentRunResult(exported, "text");
    expect(textOut.stdout).toContain("Saved 1300000 bytes to /tmp/page.html");
    expect(textOut.stdout).toContain("[truncated of 25000 chars");
  });
});
