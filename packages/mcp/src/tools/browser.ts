/**
 * The one MCP tool, `browser`. Every turn pays for its definition again, so the description lists
 * everyday commands concisely and names the rest for `help <command>`.
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import type { Capability } from "@/contracts";

const EVERYDAY = [
  "goto <url> | back | forward | reload",
  'click <t> [--force] | press <key> | select <t> "<v>"',
  'fill <t> "<text>" [--submit] | type "<text>" | check | uncheck',
  "wait <ms>|--text|--gone|--gone-target|--url|--response|--network|--load|--quiet|--fn|<t>",
  "tab list|new [--instance <id>] [--window <id|new>] [<url>]|select|activate|close",
  "window list|new [--url <u>] [--focus]|focus <id>|close <id>",
  "instance list|use <id|label>|default  # alias: browser",
  "snapshot [<t>] [-i] [--depth N] [--path <f>|--save]",
  'find "<text>" | get text|html|markdown|links|meta|value|attr|count|box|url|title [<t>] [--outer]',
  'screenshot [<t>] [--full] [--path <f>] | eval [--raw|--pretty] "<js>"',
];

/** Named only; `help <command>` prints their syntax */
export const MORE_COMMANDS = [
  "scroll",
  "hover",
  "drag",
  "upload",
  "download",
  "pdf",
  "dialog",
  "console",
  "requests",
  "request",
  "cookies",
  "storage",
  "session",
];

/** Named only, and only for sessions with the capability */
const CAPABILITY_COMMANDS: Record<Capability, string> = { cdp: "cdp" };

export function browserDescription(
  capabilities: readonly Capability[] = [],
): string {
  const more = [
    ...MORE_COMMANDS,
    ...capabilities.map((capability) => CAPABILITY_COMMANDS[capability]),
  ];
  return [
    "Controls Chrome; one cmd/line, batch steps (parallel:true or --tab <id>). Cap 10k (75k --max all); --path|--save for full.",
    ...EVERYDAY,
    `More (help <cmd>): ${more.join(", ")}`,
    "Targets: ref (e12), getByRole/Label/Text('…'), CSS. Instance=profile; Window=window; Session=tab group.",
  ].join("\n");
}

export function browserTool(capabilities: readonly Capability[] = []): Tool {
  return {
    name: "browser",
    description: browserDescription(capabilities),
    inputSchema: {
      type: "object",
      properties: {
        commands: {
          type: "string",
          description: "Command lines, one per line",
        },
        session: { type: "string", description: "Task session ID" },
        instance: { type: "string", description: "Instance ID/label" },
        window: { type: "number", description: "Window ID" },
        tab: { type: "number", description: "Tab ID (parallel)" },
        mode: { type: "string", enum: ["auto", "native", "debugger"] },
        parallel: { type: "boolean", description: "Run lines concurrently" },
        concurrency: { type: "number", description: "Parallel limit (1-16)" },
      },
      required: ["commands"],
    },
    annotations: {
      title: "Browser",
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
  };
}
