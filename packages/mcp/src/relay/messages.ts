/** Messages for the model (and the user reading along) about the browser connection, kept together so the engine and the relay word things the same way. `NO_EXTENSION_MESSAGE`, `RECONNECTING_MESSAGE`, and `pairingRequiredMessage()` are in `@browsermcp/protocol`, shared with the extension */
export { RECONNECTING_MESSAGE } from "@browsermcp/protocol";

const HOME_PAGE = "https://browsermcp.io";

export const PAUSED_MESSAGE =
  "The user paused Browser MCP. Ask them to click Resume in its popup";

export const UPDATE_EXTENSION_MESSAGE = `The Browser MCP extension is outdated. Update it: open chrome://extensions, turn on Developer mode and click Update, then accept the new permission Chrome asks for. If you use the self-built extension, run \`pnpm --filter @browsermcp/extension build\` and reload it in chrome://extensions. Steps: ${HOME_PAGE}`;

export const UPDATE_SERVER_MESSAGE = `The Browser MCP extension is newer than this server. Update @browsermcp/mcp (or run \`browsermcp daemon restart\` after rebuilding) and retry. Steps: ${HOME_PAGE}`;

/** A tab or browser named by an agent belongs to a browser (profile) that isn't connected now */
export function browserDisconnectedMessage(label: string): string {
  return `${label} disconnected from Browser MCP. It reconnects by itself while it's open; meanwhile use a tab of another browser (MCP: \`tab list\`, \`browser list\`; CLI: \`browsermcp tab list\`, \`browsermcp instance list\`)`;
}

export function noSuchBrowserMessage(name: string): string {
  return `There's no browser ${JSON.stringify(name)}. Run \`browser list\` (MCP) or \`browsermcp instance list\` (CLI)`;
}

export function ambiguousBrowserMessage(name: string, ids: string[]): string {
  return `Several browsers are named ${JSON.stringify(name)}: use an ID (${ids.join(", ")}) from \`browser list\` (MCP) or \`browsermcp instance list\` (CLI)`;
}

/** The reason `anotherBrowser` closes a browser with, when `MAX_BROWSERS` are connected */
export function tooManyBrowsersReason(max: number): string {
  return `Browser MCP is connected to ${max} browsers already`;
}

export function rejectedExtensionMessage(extensionId: string): string {
  return `The extension ${extensionId} tried to connect but isn't allowed. If it's a development build, add its ID to BROWSER_MCP_EXTENSION_IDS (comma-separated) in the AI app's MCP config for @browsermcp/mcp and restart the AI app or reconnect the MCP server`;
}

export const TAB_DETACHED_MESSAGE =
  "The tab detached from the debugger before it was ready, so Browser MCP let it go. Another extension on the page may keep putting its frame back. Try again, or use another tab";

/** `browser`: the tab's browser's label, while several are connected */
export function noSuchTabMessage(tabId: number, browser?: string): string {
  return `There's no tab ${tabId} in ${browser ?? "the connected browser"} (it or its window may have been closed). Run \`tab list\` (or \`browsermcp tab list\`), or open a fresh tab with \`tab new\` / \`goto\``;
}
