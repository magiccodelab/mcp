import type { ClientHello, SessionGroupInfo } from "@/contracts";

/** Names of well-known MCP clients (`initialize`'s `clientInfo.name`), for display metadata */
const KNOWN_APPS: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-ai": "Claude",
  "cursor-vscode": "Cursor",
  "codex-mcp-client": "Codex",
  "Visual Studio Code": "VS Code",
  "windsurf-client": "Windsurf",
  "gemini-cli-mcp-client": "Gemini CLI",
  zed: "Zed",
};

/** Human-readable client display name from `ClientHello.client` */
export function clientDisplayName(client: ClientHello["client"]): string {
  const rawName = client.name?.trim() || "AI app";
  return (
    KNOWN_APPS[rawName] ??
    client.title?.trim() ??
    rawName.charAt(0).toUpperCase() + rawName.slice(1)
  );
}

/** Builds a task-isolated `SessionGroupInfo` descriptor */
export function sessionGroupFromClient(
  sessionId: string,
  client: ClientHello["client"],
): SessionGroupInfo {
  return {
    id: sessionId,
    name: sessionId,
    clientName: clientDisplayName(client),
  };
}

/** @deprecated Use `clientDisplayName` / `sessionGroupFromClient` */
export function appFromClient(client: ClientHello["client"]): SessionGroupInfo {
  const rawName = client.name?.trim() || "AI app";
  const name = clientDisplayName(client);
  const id =
    rawName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "app";
  return { id, name };
}
