import type { Browser } from "wxt/browser";

import {
  type CleanupPolicy,
  type ConnectedInstanceSummary,
  type DefaultInstanceState,
  MAX_IDLE_TIMEOUT_MINUTES,
  type SessionCleanupAction,
  type TabOrigin,
} from "@browsermcp/protocol";

export type {
  CleanupPolicy,
  ConnectedInstanceSummary,
  DefaultInstanceState,
  SessionCleanupAction,
  TabOrigin,
};

/** Supported cleanup behaviors when a task session ends or is idle-reclaimed */
export const SESSION_CLEANUP_ACTIONS = [
  "close-ai-tabs",
  "ungroup-only",
  "keep",
] as const satisfies readonly SessionCleanupAction[];

export function isValidSessionCleanupAction(
  value: unknown,
): value is SessionCleanupAction {
  return (
    typeof value === "string" &&
    (SESSION_CLEANUP_ACTIONS as readonly string[]).includes(value)
  );
}

export function isValidIdleTimeoutMinutes(
  value: unknown,
): value is number | null {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= MAX_IDLE_TIMEOUT_MINUTES)
  );
}

export function validateCleanupPolicy(policy: unknown): CleanupPolicy {
  if (typeof policy !== "object" || policy === null) {
    throw new Error("Invalid cleanup policy");
  }
  const { onSessionEnd, idleTimeoutMinutes } = policy as {
    onSessionEnd?: unknown;
    idleTimeoutMinutes?: unknown;
  };
  if (!isValidSessionCleanupAction(onSessionEnd)) {
    throw new Error(`Invalid cleanup action: ${String(onSessionEnd)}`);
  }
  if (!isValidIdleTimeoutMinutes(idleTimeoutMinutes)) {
    throw new Error(
      `Invalid idle timeout minutes: ${String(idleTimeoutMinutes)} (expected null or integer 1..${MAX_IDLE_TIMEOUT_MINUTES})`,
    );
  }
  return { onSessionEnd, idleTimeoutMinutes };
}

/** Chrome's tab group colors, in the order sessions get them */
export const TAB_GROUP_COLORS = [
  "blue",
  "red",
  "yellow",
  "green",
  "pink",
  "purple",
  "cyan",
  "orange",
  "grey",
] as const satisfies readonly `${Browser.tabGroups.Color}`[];
export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number];

/** Roughly how Chrome draws each group color in light mode, for the toolbar badge and the popup */
export const TAB_GROUP_HEX: Record<TabGroupColor, string> = {
  blue: "#1a73e8",
  red: "#d93025",
  yellow: "#f9ab00",
  green: "#188038",
  pink: "#d01884",
  purple: "#a142f4",
  cyan: "#007b83",
  orange: "#fa903e",
  grey: "#5f6368",
};

/** Chrome's text color on each light-mode group color: dark on the light ones */
export const TAB_GROUP_TEXT: Record<TabGroupColor, string> = {
  blue: "#fff",
  red: "#fff",
  yellow: "#202124",
  green: "#fff",
  pink: "#fff",
  purple: "#fff",
  cyan: "#fff",
  orange: "#202124",
  grey: "#fff",
};

/** Roughly how Chrome draws each group color in dark mode, for dark-mode badge parity */
export const TAB_GROUP_HEX_DARK: Record<TabGroupColor, string> = {
  blue: "#8ab4f8",
  red: "#f28b82",
  yellow: "#fdd663",
  green: "#81c995",
  pink: "#ff8bcb",
  purple: "#c58af9",
  cyan: "#78d9ec",
  orange: "#fcad70",
  grey: "#dadce0",
};

/** Chrome's text color on each dark-mode group color */
export const TAB_GROUP_TEXT_DARK: Record<TabGroupColor, string> = {
  blue: "#202124",
  red: "#202124",
  yellow: "#202124",
  green: "#202124",
  pink: "#202124",
  purple: "#202124",
  cyan: "#202124",
  orange: "#202124",
  grey: "#202124",
};

/**
 * The connection to the Browser MCP daemon, as the popup shows it. Failures stay until another outcome replaces them, so the popup doesn't flicker while the extension retries
 */
export type ConnectionStatus =
  /** Looking for the daemon on its ports (none found yet, or it went away) */
  | { state: "searching" }
  | {
      state: "connected";
      port: number;
      daemonVersion: string;
      /** The daemon's public key (base64 SPKI) */
      publicKey: string;
      /** The six-digit pairing code for this connection (`pairingCode()`), when the key wasn't allowed yet as it connected */
      code?: string;
      /** `pending` until the user clicks **Allow** for this key */
      pairing: "paired" | "pending";
    }
  /** The program on the port couldn't sign the challenge with the key it sent, so it isn't offered **Allow** */
  | { state: "untrusted" }
  /** The daemon's protocol is older than the extension's */
  | { state: "updateServer"; daemonVersion?: string }
  /** The daemon's protocol is newer than the extension's */
  | { state: "updateExtension"; daemonVersion?: string }
  /** The daemon refused this browser (close code 4002): too many browsers are connected (`MAX_BROWSERS`), or, with daemons before 2.4, another browser or profile holds its connection */
  | { state: "anotherBrowser" };

/** A tab inside an active task session, for the popup */
export type BrowserControlTab = {
  tabId: number;
  windowId?: number;
  title: string;
  url: string;
  attached: boolean;
  origin: TabOrigin;
  active?: boolean;
  frozen?: boolean;
  discarded?: boolean;
  netCaptureArmed?: boolean;
};

/** Compact connection health summary displayed in Popup Settings */
export type BrowserControlDiagnosticsSummary = {
  reconnectCount: number;
  lastDisconnectReason: string | null;
  wsConnectedAt: number | null;
  swStartedAt: number;
};

/** An isolated AI task session using the browser, with its tabs, for the popup */
export type BrowserControlSession = {
  id: string;
  name: string;
  clientName?: string;
  color: TabGroupColor;
  tabs: BrowserControlTab[];
};

/** What the popup shows (`getBrowserControl`) */
export type BrowserControlView = {
  connection: ConnectionStatus;
  /** A 0.1.x server answers on port 9009 (shown even while a 2.0 daemon is connected) */
  legacyServer: boolean;
  paused: boolean;
  /** The custom port to look for the daemon on, or `null` for the default ports */
  relayPort: number | null;
  /** The name the user gave this browser profile (`ExtensionState.label`), or `null` */
  label: string | null;
  /** Fixed human-/AI-selectable browser instance ID (`instance-xxxxxx`) */
  instanceId: string;
  /** Daemon version reported by `connection` (`connected`, `updateServer`, or `updateExtension`), when known */
  daemonVersion?: string;
  /** User-configured session cleanup and idle auto-reclaim policy */
  cleanupPolicy: CleanupPolicy;
  /** Global unique default browser instance state synced from the daemon, or null when disconnected/unknown */
  defaultInstance?: DefaultInstanceState | null;
  /** Number of normal browser windows visible in this profile */
  windowCount?: number;
  /** Total managed tabs across active task sessions */
  managedTabCount?: number;
  /** Lightweight connection health summary for Settings */
  diagnosticsSummary?: BrowserControlDiagnosticsSummary;
  sessions: BrowserControlSession[];
};

/** Alias for `BrowserControlView` */
export type BrowserControlState = BrowserControlView;
