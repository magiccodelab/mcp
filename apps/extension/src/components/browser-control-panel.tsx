import { type CSSProperties, useState } from "react";

import { KeyRoundIcon, PauseIcon, PlayIcon } from "lucide-react";

import {
  type BrowserControlView,
  type ConnectionStatus,
  sendBrowserControlMessage,
  TAB_GROUP_HEX,
  TAB_GROUP_HEX_DARK,
  TAB_GROUP_TEXT,
  TAB_GROUP_TEXT_DARK,
  type TabGroupColor,
  useBrowserControl,
} from "@browsermcp/extension-core/popup";

import { InstanceBadge } from "./instance-badge";
import { APP_NAME, UPDATE_EXTENSION_URL, UPDATE_SERVER_URL } from "./links";
import { Alert, Button, ErrorAlert, openPage } from "./ui";

function groupStyle(color: TabGroupColor): CSSProperties {
  return {
    "--group-bg": TAB_GROUP_HEX[color],
    "--group-fg": TAB_GROUP_TEXT[color],
    "--group-dark-bg": TAB_GROUP_HEX_DARK[color],
    "--group-dark-fg": TAB_GROUP_TEXT_DARK[color],
  } as CSSProperties;
}

/**
 * The popup's browser control: the fixed instance ID, the connection to the Browser MCP server (or what to update), **Allow** for a new server, active task sessions with their tabs, and **Stop** / **Resume**
 */
export function BrowserControlPanel({
  view: externalView,
  refresh: externalRefresh,
}: {
  view?: BrowserControlView | null;
  refresh?: () => Promise<void>;
} = {}) {
  const [polledView, polledRefresh] = useBrowserControl();
  const view = externalView !== undefined ? externalView : polledView;
  const refresh = externalRefresh ?? polledRefresh;
  const [error, setError] = useState<string | null>(null);

  if (!view) {
    return null;
  }

  const run = (action: () => Promise<void>) => async () => {
    setError(null);
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
    await refresh();
  };

  const { connection } = view;
  const paired =
    connection.state === "connected" && connection.pairing === "paired";
  const allManagedWindowIds = new Set(
    view.sessions.flatMap((s) =>
      s.tabs
        .map((t) => t.windowId)
        .filter((id): id is number => typeof id === "number"),
    ),
  );
  const showWindowBadges =
    allManagedWindowIds.size > 1 || (view.windowCount ?? 1) > 1;
  const managedTabCount =
    view.managedTabCount ??
    view.sessions.reduce((sum, s) => sum + s.tabs.length, 0);

  return (
    <div className="flex flex-col">
      <InstanceBadge
        instanceId={view.instanceId}
        label={view.label}
        defaultInstance={view.defaultInstance}
        connected={paired}
        onSetDefault={(targetId) =>
          run(() =>
            sendBrowserControlMessage("setDefaultInstance", {
              instanceId: targetId,
            }),
          )()
        }
        className="border-t"
      />
      {error && (
        <div className="px-4 py-2">
          <ErrorAlert>{error}</ErrorAlert>
        </div>
      )}
      <ConnectionAlert
        connection={connection}
        legacyServer={view.legacyServer}
        daemonVersion={view.daemonVersion}
        onAllow={(publicKey) =>
          run(() => sendBrowserControlMessage("allowDaemon", { publicKey }))()
        }
        onRetry={run(() => sendBrowserControlMessage("ping"))}
      />

      {paired && (
        <section
          aria-labelledby="browser-control-sessions"
          className="space-y-3 px-4 py-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h2
              id="browser-control-sessions"
              className="text-xs font-medium text-muted-foreground"
            >
              Task sessions
            </h2>
            {view.sessions.length > 0 && (
              <span
                data-testid="concurrency-summary"
                className="text-[11px] text-muted-foreground"
              >
                {managedTabCount} {managedTabCount === 1 ? "tab" : "tabs"}
                {(view.windowCount ?? 0) > 1
                  ? ` · ${view.windowCount} windows`
                  : ""}
              </span>
            )}
          </div>
          {view.sessions.length === 0 ? (
            <p className="text-muted-foreground">No active task sessions.</p>
          ) : (
            <ul className="space-y-3">
              {view.sessions.map((session) => {
                const vars = groupStyle(session.color);
                return (
                  <li key={session.id} data-testid={`session-${session.id}`}>
                    {/* The session's tab group as Chrome draws it in light/dark mode: its name on its color, and a line in that color by its tabs */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="tab-group-badge inline-block max-w-full truncate rounded-md px-1.5 py-px text-xs font-medium"
                          style={vars}
                        >
                          {session.name}
                        </span>
                        {session.clientName &&
                          session.clientName !== session.name && (
                            <span className="min-w-0 truncate text-xs text-muted-foreground">
                              {session.clientName}
                            </span>
                          )}
                      </div>
                      <Button
                        type="button"
                        variant="link"
                        size="inline"
                        data-testid={`cleanup-session-${session.id}`}
                        className="shrink-0 text-[11px] text-muted-foreground hover:text-foreground"
                        onClick={run(() =>
                          sendBrowserControlMessage("cleanupSession", {
                            sessionId: session.id,
                          }),
                        )}
                      >
                        Clean up
                      </Button>
                    </div>
                    <ul
                      className="tab-group-rail ms-1 mt-1 border-s-2 ps-1"
                      style={vars}
                    >
                      {session.tabs.map((tab) => (
                        <li
                          key={tab.tabId}
                          data-testid={`session-tab-${tab.tabId}`}
                          data-origin={tab.origin}
                        >
                          <button
                            type="button"
                            title={tab.url}
                            className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-start outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                            onClick={run(() =>
                              sendBrowserControlMessage("switchToTab", {
                                tabId: tab.tabId,
                              }),
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate">
                              {tab.title || tab.url}
                            </span>
                            {showWindowBadges &&
                              typeof tab.windowId === "number" && (
                                <span
                                  data-testid="tab-window-badge"
                                  title={`Window ${tab.windowId}`}
                                  className="shrink-0 rounded border border-border bg-background px-1 py-px font-mono text-[10px] text-muted-foreground"
                                >
                                  W{tab.windowId}
                                </span>
                              )}
                            {tab.netCaptureArmed && (
                              <span
                                data-testid="net-capture-badge"
                                className="shrink-0 rounded border border-border bg-muted px-1 py-px text-[10px] font-medium text-muted-foreground"
                              >
                                Net
                              </span>
                            )}
                            {tab.origin === "user" && (
                              <span
                                data-testid="user-tab-badge"
                                className="shrink-0 rounded border border-border bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground"
                              >
                                User tab
                              </span>
                            )}
                            {tab.attached && (
                              <span className="shrink-0 text-xs font-medium text-success">
                                In use
                              </span>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      <div className="space-y-2 border-t px-4 py-3">
        {view.paused && (
          <p className="text-muted-foreground">
            Agents are paused until you resume them.
          </p>
        )}
        {view.paused ? (
          <Button
            size="wide"
            onClick={run(() => sendBrowserControlMessage("resumeAgents"))}
          >
            <PlayIcon />
            Resume
          </Button>
        ) : (
          <Button
            variant="destructive"
            size="wide"
            onClick={run(() => sendBrowserControlMessage("stopAgents"))}
          >
            <PauseIcon />
            Stop
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * One of three states: connected (or waiting for **Allow**), waiting for the server, or an update to make. A 0.1.x server answering on its port counts as an outdated server
 */
function ConnectionAlert({
  connection,
  legacyServer,
  daemonVersion,
  onAllow,
  onRetry,
}: {
  connection: ConnectionStatus;
  legacyServer: boolean;
  daemonVersion?: string;
  onAllow: (publicKey: string) => void;
  onRetry: () => void;
}) {
  if (connection.state === "connected") {
    return connection.pairing === "pending" ? (
      <AllowAlert connection={connection} onAllow={onAllow} />
    ) : (
      <>
        {legacyServer && (
          <UpdateAlert kind="server" daemonVersion={daemonVersion} />
        )}
        <p className="flex items-center gap-2 border-y bg-muted/60 px-4 py-2">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full bg-success"
          />
          <span className="min-w-0 flex-1 truncate">
            Connected to the {APP_NAME} server
          </span>
          <span className="shrink-0 font-mono text-xs text-muted-foreground">
            :{connection.port}
          </span>
        </p>
      </>
    );
  }
  if (connection.state === "updateExtension") {
    return (
      <UpdateAlert
        kind="extension"
        daemonVersion={daemonVersion ?? connection.daemonVersion}
      />
    );
  }
  if (connection.state === "updateServer" || legacyServer) {
    return (
      <UpdateAlert
        kind="server"
        daemonVersion={
          daemonVersion ??
          (connection.state === "updateServer"
            ? connection.daemonVersion
            : undefined)
        }
      />
    );
  }
  // Searching, the server refused this browser (too many connected, or another one in use with servers before 2.4), or the program on the port couldn't be verified
  if (connection.state === "untrusted") {
    return (
      <div className="px-4 pb-3">
        <Alert
          variant="destructive"
          title={`Waiting for the ${APP_NAME} server`}
        >
          The program on its port couldn't prove it's the {APP_NAME} server.
          Restart your AI app, and if this stays, check what else runs on ports
          9010–9012.
        </Alert>
      </div>
    );
  }
  return (
    <div role="alert" className="space-y-1.5 border-y bg-muted/60 px-4 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 font-medium">
          <span
            aria-hidden
            className="size-2 shrink-0 animate-pulse rounded-full bg-muted-foreground/60 motion-reduce:animate-none"
          />
          Waiting for the {APP_NAME} server
        </p>
        <Button type="button" variant="link" size="inline" onClick={onRetry}>
          Reconnect
        </Button>
      </div>
      <p className="ps-4 text-muted-foreground">
        {connection.state === "anotherBrowser"
          ? `Another browser is using ${APP_NAME}, or too many are connected. This one connects once there's room.`
          : `Start an AI app that uses ${APP_NAME}. The extension reconnects automatically.`}
      </p>
    </div>
  );
}

function AllowAlert({
  connection,
  onAllow,
}: {
  connection: Extract<ConnectionStatus, { state: "connected" }>;
  onAllow: (publicKey: string) => void;
}) {
  return (
    <section
      role="alert"
      aria-labelledby="browser-control-allow"
      className="space-y-3 border-t px-4 py-4"
    >
      <div className="flex gap-2">
        <KeyRoundIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="space-y-1">
          <h2 id="browser-control-allow" className="font-semibold">
            Allow {APP_NAME} on this computer?
          </h2>
          <p className="text-muted-foreground">
            Allow it only if you use {APP_NAME} in an AI app. The AI app shows
            the same code.
          </p>
        </div>
      </div>
      {connection.code && (
        <p className="rounded-lg bg-muted py-2.5 text-center font-mono text-lg font-medium tracking-wide">
          Code: {connection.code}
        </p>
      )}
      <Button size="wide" onClick={() => onAllow(connection.publicKey)}>
        Allow
      </Button>
    </section>
  );
}

function UpdateAlert({
  kind,
  daemonVersion,
}: {
  kind: "server" | "extension";
  daemonVersion?: string;
}) {
  return (
    <div className="px-4 py-3">
      <Alert variant="destructive" title={`Update the ${APP_NAME} ${kind}`}>
        {kind === "server" ? (
          <>
            {daemonVersion ? `Detected server v${daemonVersion}. ` : ""}
            Update your local{" "}
            <code className="font-mono text-xs">mcp-server-browsermcp</code> and
            run{" "}
            <code className="font-mono text-xs">browsermcp daemon restart</code>
            , or update your AI app&apos;s MCP config and restart it.
          </>
        ) : (
          <>
            {daemonVersion ? `Connected server is v${daemonVersion}. ` : ""}
            Get the latest source and build it again, then click Reload for it
            in chrome://extensions.
          </>
        )}
        <div className="mt-3">
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              openPage(
                kind === "server" ? UPDATE_SERVER_URL : UPDATE_EXTENSION_URL,
              )
            }
          >
            How to update
          </Button>
        </div>
      </Alert>
    </div>
  );
}
