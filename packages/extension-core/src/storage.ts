import { storage } from "wxt/utils/storage";

import {
  DEFAULT_CLEANUP_ACTION,
  DEFAULT_IDLE_TIMEOUT_MINUTES,
  type DiagnosticEvent,
  type SessionCleanupAction,
  type TabOrigin,
} from "@browsermcp/protocol";

import type { ConnectionStatus, TabGroupColor } from "./types";

/*
 * Browser control's state lives in `storage.session`: it survives the service worker stopping (which Chrome does whenever it's idle), but not a browser restart. Debugger attached tab IDs and ring-buffer diagnostics also live in `storage.session` so MV3 service worker restarts can probe/recover or safely detach orphaned sessions and preserve disconnect history. What the user chose (paired keys, the port, the browser's name, cleanup policy) and the browser's IDs are in `storage.local`
 */

/** The connection to the daemon, for the popup. Reset when the service worker starts, so it never shows a connection that's gone */
export const connectionStatusItem = storage.defineItem<ConnectionStatus>(
  "session:browserControlConnection",
  { fallback: { state: "searching" } },
);

/** The user pressed **Stop** (or Cancel on Chrome's debugging bar) and hasn't pressed **Resume** */
export const pausedItem = storage.defineItem<boolean>(
  "session:browserControlPaused",
  { fallback: false },
);

export type SessionGroupRecord = {
  name: string;
  clientName?: string;
  color: TabGroupColor;
  /** The session's tab groups: one per window it has tabs in */
  groupIds: number[];
};

export type SessionGroups = {
  /** By session ID (`SessionGroupInfo.id`) */
  sessions: Record<string, SessionGroupRecord>;
  /** The session each tab is assigned to, by tab ID: the tabs in its groups, and pinned tabs, which can't be grouped */
  tabSessions: Record<number, string>;
  /** Ownership origin of each tracked tab (`"ai"` vs `"user"`); only `"ai"` tabs may ever be closed on cleanup */
  tabOrigins: Record<number, TabOrigin>;
};

export const sessionGroupsItem = storage.defineItem<SessionGroups>(
  "session:browserControlSessions",
  { fallback: { sessions: {}, tabSessions: {}, tabOrigins: {} } },
);

/** The session that acted last (`activity`), whose color the toolbar badge has */
export const lastActiveSessionItem = storage.defineItem<string | null>(
  "session:browserControlLastActiveSession",
  { fallback: null },
);

/** A 0.1.x server answers on `LEGACY_PORT`, and the extension answers its commands with `LEGACY_SERVER_MESSAGE`. The popup shows the update steps and the toolbar icon "!" */
export const legacyServerItem = storage.defineItem<boolean>(
  "session:browserControlLegacyServer",
  { fallback: false },
);

/** The daemon keys (base64 SPKI) the user clicked **Allow** for. In `storage.local`, so pairing survives browser restarts and updates */
export const pairedDaemonKeysItem = storage.defineItem<string[]>(
  "local:pairedDaemonKeys",
  { fallback: [] },
);

/** The daemon's port when it runs with `--port`, set by hand (e.g. `chrome.storage.local.set({ relayPort: 9123 })` in the service worker's console) or by tests. Only that port is tried then; otherwise `RELAY_PORTS` */
export const relayPortItem = storage.defineItem<number | null>(
  "local:relayPort",
  { fallback: null },
);

/** This browser profile's ID for the daemon (`hello`'s `browserId`, from `createBrowserId()`), made once. In `storage.local`, so the daemon knows the profile again after either side restarts */
export const browserIdItem = storage.defineItem<string | null>(
  "local:browserId",
  { fallback: null },
);

/** Fixed human-/AI-readable browser instance ID (`hello`'s `instanceId`, from `createInstanceId()`), made once and persisted in `storage.local` */
export const instanceIdItem = storage.defineItem<string | null>(
  "local:instanceId",
  { fallback: null },
);

/** The name the user gave this browser profile in the popup's settings (`ExtensionState.label`), trimmed and capped (`normalizeBrowserLabel()`), or null */
export const browserLabelItem = storage.defineItem<string | null>(
  "local:browserLabel",
  { fallback: null },
);

/** What happens to a task session's tabs when the session ends or is idle-reclaimed */
export const sessionCleanupActionItem =
  storage.defineItem<SessionCleanupAction>("local:sessionCleanupAction", {
    fallback: DEFAULT_CLEANUP_ACTION,
  });

/** Idle timeout in minutes before inactive task sessions are reclaimed, or `null` when disabled */
export const sessionIdleTimeoutMinutesItem = storage.defineItem<number | null>(
  "local:sessionIdleTimeoutMinutes",
  { fallback: DEFAULT_IDLE_TIMEOUT_MINUTES },
);

/** When a window of this profile last gained focus (`ExtensionState.lastFocusedAt`), so a service worker restart keeps it */
export const lastFocusedAtItem = storage.defineItem<number | null>(
  "session:browserControlLastFocusedAt",
  { fallback: null },
);

/** Development and test builds only: the port to look for a 0.1.x server on instead of `LEGACY_PORT`, so the smoke test can run a fake one on a random port without touching 9009 */
export const legacyPortItem = storage.defineItem<number | null>(
  "local:legacyPort",
  { fallback: null },
);

/** Tab IDs currently attached by this extension's `chrome.debugger` sessions, persisted in `storage.session` so MV3 service worker restarts can probe/recover live sessions or cleanly detach stale ones without touching user DevTools */
export const attachedTabIdsItem = storage.defineItem<number[]>(
  "session:browserControlAttachedTabIds",
  { fallback: [] },
);

/** Tab IDs whose `autoDiscardable` was set to `false` by this extension, persisted in `storage.session` so MV3 SW restarts can still restore `autoDiscardable: true` on cleanup/detach */
export const protectedAutoDiscardableTabsItem = storage.defineItem<number[]>(
  "session:browserControlProtectedTabs",
  { fallback: [] },
);

/** Window IDs created by AI tasks (`nativeCreateWindow` / `newWindow`), persisted in `storage.session` so `nativeCloseWindow` can safely verify AI ownership across MV3 SW restarts */
export const aiWindowIdsItem = storage.defineItem<number[]>(
  "session:browserControlAiWindowIds",
  { fallback: [] },
);

export type PersistedArmedNetTab = {
  tabId: number;
  config: {
    urlPatterns: string[];
    maxEntries: number;
    maxBodyBytes: number;
  };
  mainCtrlEvent: string;
  isolatedCtrlEvent: string;
  dataChannel: string;
  sessionToken: string;
};

/** Control metadata for tabs armed with passive network capture, persisted in `storage.session` so MV3 SW restarts can resume capturing or cleanly disarm proxies */
export const armedNetTabsItem = storage.defineItem<
  Record<number, PersistedArmedNetTab>
>("session:browserControlArmedNetTabs", { fallback: {} });

export type PersistedDiagnosticsState = {
  reconnectCount: number;
  lastDisconnectReason: string | null;
  recentEvents: DiagnosticEvent[];
};

/** Ring-buffer diagnostics (last 100 connection, heartbeat, debugger, and error events) persisted in `storage.session` across MV3 service worker restarts */
export const diagnosticsStateItem =
  storage.defineItem<PersistedDiagnosticsState>(
    "session:browserControlDiagnostics",
    {
      fallback: {
        reconnectCount: 0,
        lastDisconnectReason: null,
        recentEvents: [],
      },
    },
  );
