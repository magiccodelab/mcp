/** Protocol constants shared between the extension and the Browser MCP daemon. */

/** Bumped on breaking changes. Each side states the versions it supports, so later releases can stay compatible */
export const RELAY_PROTOCOL_VERSION = 2;

/** The default ports the daemon tries in order and the extension probes (`--port` sets another port for both). 9010 is preferred; 9011–9012 avoid single-port deadlock */
export const RELAY_PORTS = [9010, 9011, 9012] as const;

/** 0.1.x servers' port. Nothing of ours listens there; the extension only probes it (`no-cors`) to find an old server */
export const LEGACY_PORT = 9009;

/** A port the user can give `--port` and the extension: 1024–65535 (not privileged), and not `LEGACY_PORT` */
export function isValidRelayPort(port: number): boolean {
  return (
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    port !== LEGACY_PORT
  );
}

/** What the extension answers every 0.1.x server command with, so the agent tells the user why the browser stopped working */
export const LEGACY_SERVER_MESSAGE =
  "Browser MCP's extension is now 2.0. Update the MCP server: use @browsermcp/mcp@latest in your AI app's MCP config and restart the app";

/** What tool calls answer while no 2.0 extension is connected (none, or a 1.x one, which only dials 9009) */
export const NO_EXTENSION_MESSAGE =
  "No browser is connected. Install the Browser MCP extension, or update it to 2.0: open chrome://extensions, turn on Developer mode and click Update";

/** No browser is connected, but one disconnected a moment ago and comes back by itself */
export const RECONNECTING_MESSAGE =
  "The browser is reconnecting to Browser MCP. Try again in a moment";

/** How many browsers (profiles) a daemon connects at once. One more is refused with `RelayCloseCode.anotherBrowser` */
export const MAX_BROWSERS = 8;

/** Names the product in `/browsermcp/status`, so the extension doesn't mistake another program on the port for the daemon */
export const RELAY_PRODUCT = "browsermcp";

/** The extension's ID in the Chrome Web Store, which the daemon accepts on `/extension` (its `Origin`) */
export const CHROME_WEB_STORE_EXTENSION_ID = "bjfgambnhccakkhmkepdoekmckoijdlc";

/** The ID of the extension built from source (`@browsermcp/extension`), whose manifest has a fixed `key` */
export const SELF_BUILT_EXTENSION_ID = "imlplcjlhgpajopdbpbngiadkcmdbgob";

export const RelayPaths = {
  status: "/browsermcp/status",
  extension: "/extension",
  /** The daemon's own Playwright connection, with `?token=` */
  cdp: "/cdp",
  /** The thin processes and CLI clients (`@browsermcp/mcp`), with `?token=` */
  client: "/client",
  /** `POST`, with `?token=`: a newer thin process asks an older daemon to exit */
  shutdown: "/shutdown",
} as const;

export const RelayCloseCode = {
  /** The other side's protocol version isn't supported. The reason says which side to update: `RelayUpdateReason` */
  unsupportedProtocol: 4001,
  /** Too many browsers (profiles) are connected (`MAX_BROWSERS`), or another browser holds this `instanceId`/`browserId` */
  anotherBrowser: 4002,
  /** The daemon is exiting (idle, or replaced by a newer one). The extension reconnects */
  shuttingDown: 4003,
} as const;

/** The reasons sent with `RelayCloseCode.unsupportedProtocol` */
export const RelayUpdateReason = {
  updateExtension: "update-extension",
  updateServer: "update-server",
} as const;
export type RelayUpdateReason =
  (typeof RelayUpdateReason)[keyof typeof RelayUpdateReason];

/** How often the daemon pings the extension, and how long it waits for the pong before closing the connection */
export const RELAY_PING_INTERVAL_MS = 20_000;
export const RELAY_PING_TIMEOUT_MS = 10_000;

/** Extension-initiated application-level heartbeat interval (< 30s MV3 SW idle timer; resets timer via DOMWebSocket activity) */
export const RELAY_APP_HEARTBEAT_INTERVAL_MS = 20_000;
/** Close the relay socket if no application-level frame arrives within this window */
export const RELAY_APP_SILENCE_TIMEOUT_MS = 60_000;
/** Timeout for opening a relay WebSocket and completing the hello/welcome handshake */
export const RELAY_CONNECT_TIMEOUT_MS = 10_000;
/** Grace window to wait for an extension to (re)connect before reporting it unavailable */
export const RELAY_RECONNECT_GRACE_MS = 15_000;
/** Upper bound per WebSocket JSON frame (32 MiB) to prevent WS 1009 disconnect loops */
export const RELAY_MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
/** Default idle time in `auto` mode before detaching `chrome.debugger` to dismiss Chrome's debugging infobar */
export const DEFAULT_AUTO_DETACH_IDLE_MS = 25_000;

/** The extension's reconnect delays, the last repeated */
export const RELAY_RECONNECT_DELAYS_MS = [1000, 2000, 3000, 5000] as const;

/** Capability announced in `hello.capabilities` when the extension supports zero-debugger native tab/scripting operations */
export const NATIVE_TAB_OPS_CAPABILITY = "nativeTabOps" as const;
/** Capability announced when the extension supports zero-CDP visible viewport capture (`nativeCaptureVisibleTab`) */
export const NATIVE_CAPTURE_CAPABILITY = "nativeCapture" as const;
/** Capability announced when the extension exposes session ring-buffer diagnostics (`getDiagnostics`) */
export const DIAGNOSTICS_CAPABILITY = "diagnostics" as const;
/** Capability announced when the extension supports background tab protection (`protectTab`, `autoDiscardable: false`) */
export const BG_PROTECT_CAPABILITY = "bgProtect" as const;
/** Capability announced when the extension and daemon support global unique default browser instance sync */
export const DEFAULT_INSTANCE_CAPABILITY = "defaultInstance" as const;

/** Default cleanup action when a task session ends or is idle-reclaimed */
export const DEFAULT_CLEANUP_ACTION = "close-ai-tabs" as const;

/** Default idle timeout in minutes before inactive task sessions are reclaimed */
export const DEFAULT_IDLE_TIMEOUT_MINUTES = 30;

/** Upper bound for custom idle timeout in minutes (24 hours) */
export const MAX_IDLE_TIMEOUT_MINUTES = 1440;
