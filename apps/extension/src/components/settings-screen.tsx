import {
  type ChangeEvent,
  type FormEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import { ArrowLeftIcon } from "lucide-react";
import { browser } from "wxt/browser";

import {
  type BrowserControlView,
  type CleanupPolicy,
  normalizeBrowserLabel,
  type SessionCleanupAction,
  sendBrowserControlMessage,
  useBrowserControl,
} from "@browsermcp/extension-core/popup";
import {
  MAX_IDLE_TIMEOUT_MINUTES,
  RELAY_PORTS,
  isValidRelayPort,
} from "@browsermcp/protocol";

import {
  CLEANUP_ACTION_OPTIONS,
  IDLE_PRESET_OPTIONS,
  type IdleTimeoutPreset,
  createCleanupPolicyQueue,
  idleMinutesFromPreset,
  parseCustomIdleMinutes,
  presetFromIdleMinutes,
} from "./cleanup-policy-helpers";
import { Button, ErrorAlert, Select } from "./ui";

/**
 * The popup's settings: this browser's name, for agents when several browsers or profiles are connected, the port of a server started with `--port`, and task session cleanup behavior
 */
export function SettingsScreen({
  view: externalView,
  refresh: externalRefresh,
  onBack,
}: {
  view?: BrowserControlView | null;
  refresh?: () => Promise<void>;
  onBack: () => void;
}) {
  const [polledView, polledRefresh] = useBrowserControl();
  const view = externalView !== undefined ? externalView : polledView;
  const refresh = externalRefresh ?? polledRefresh;
  const [error, setError] = useState<string | null>(null);
  const [copiedDiagnostics, setCopiedDiagnostics] = useState(false);
  const [optimisticCleanup, setOptimisticCleanup] =
    useState<CleanupPolicy | null>(null);
  const baselinePolicyRef = useRef<CleanupPolicy>({
    onSessionEnd: "close-ai-tabs",
    idleTimeoutMinutes: 30,
  });
  const cleanupQueueRef = useRef<ReturnType<
    typeof createCleanupPolicyQueue
  > | null>(null);
  useEffect(() => {
    if (view && !cleanupQueueRef.current?.isPending()) {
      baselinePolicyRef.current = view.cleanupPolicy;
    }
  }, [view]);

  const run = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
    await refresh();
  };

  const patchCleanupPolicy = (patch: Partial<CleanupPolicy>) => {
    cleanupQueueRef.current ??= createCleanupPolicyQueue(
      () => baselinePolicyRef.current,
      async (policy) => {
        setError(null);
        await sendBrowserControlMessage("setCleanupPolicy", policy);
        // Immediately advance baseline once IPC commits so no subsequent edit can ever revert to a stale view
        baselinePolicyRef.current = policy;
      },
      async () => {
        await refresh();
      },
    );
    const queue = cleanupQueueRef.current;
    const promise = queue.enqueue(patch);
    setOptimisticCleanup(queue.getLatest());
    void promise
      .catch((saveError: unknown) => {
        setError(
          saveError instanceof Error ? saveError.message : String(saveError),
        );
      })
      .finally(() => {
        if (!queue.isPending()) {
          setOptimisticCleanup(null);
        }
      });
  };

  return (
    <div className="w-80 text-[13px]">
      <div className="flex items-center gap-1 px-2 py-2">
        <Button variant="ghost" size="icon" aria-label="Back" onClick={onBack}>
          <ArrowLeftIcon className="size-5 rtl:rotate-180" />
        </Button>
        <h1 className="text-[15px] font-semibold">Settings</h1>
      </div>
      {error && (
        <div className="px-4 pb-2.5">
          <ErrorAlert>{error}</ErrorAlert>
        </div>
      )}
      {view && (
        <div className="border-t px-4 py-2.5">
          <LabelSetting
            // Remounts with the saved name, so the field shows it
            key={view.label ?? ""}
            label={view.label}
            onSave={(label) =>
              run(() => sendBrowserControlMessage("setBrowserLabel", { label }))
            }
          />
        </div>
      )}
      {view && (
        <div className="border-t px-4 py-2.5">
          <PortSetting
            // Remounts with the saved port, so the field shows it
            key={view.relayPort ?? "default"}
            relayPort={view.relayPort}
            onSave={(port) =>
              run(() => sendBrowserControlMessage("setRelayPort", { port }))
            }
          />
        </div>
      )}
      {view && (
        <div className="border-t px-4 py-2.5">
          <CleanupSetting
            cleanupPolicy={optimisticCleanup ?? view.cleanupPolicy}
            onPatch={patchCleanupPolicy}
          />
        </div>
      )}
      {view && (
        <div
          data-testid="diagnostics-section"
          className="space-y-2 border-t px-4 py-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-medium">Connection Health</h2>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="copy-diagnostics"
              onClick={async () => {
                setError(null);
                try {
                  const diag = await sendBrowserControlMessage(
                    "getDiagnostics",
                    { maxEvents: 50 },
                  );
                  await navigator.clipboard.writeText(
                    JSON.stringify(diag, null, 2),
                  );
                  setCopiedDiagnostics(true);
                  setTimeout(() => setCopiedDiagnostics(false), 1800);
                } catch (copyError) {
                  setError(
                    copyError instanceof Error
                      ? copyError.message
                      : String(copyError),
                  );
                }
              }}
            >
              {copiedDiagnostics ? "Copied" : "Copy diagnostics"}
            </Button>
          </div>
          <div className="space-y-0.5 text-xs text-muted-foreground">
            <p>
              Status:{" "}
              {view.connection.state === "connected"
                ? `Connected on :${view.connection.port}`
                : view.connection.state}
              {view.diagnosticsSummary
                ? ` · Reconnects: ${view.diagnosticsSummary.reconnectCount}`
                : ""}
            </p>
            {view.diagnosticsSummary?.lastDisconnectReason && (
              <p
                className="truncate"
                title={view.diagnosticsSummary.lastDisconnectReason}
              >
                Last disconnect: {view.diagnosticsSummary.lastDisconnectReason}
              </p>
            )}
          </div>
        </div>
      )}
      <VersionFooter daemonVersion={view?.daemonVersion} />
    </div>
  );
}

function getExtensionVersion(): string | null {
  try {
    return browser.runtime.getManifest()?.version ?? null;
  } catch {
    return null;
  }
}

function VersionFooter({ daemonVersion }: { daemonVersion?: string }) {
  const extensionVersion = getExtensionVersion();
  return (
    <div
      data-testid="version-info"
      className="flex items-center justify-between gap-2 border-t px-4 py-2 text-xs text-muted-foreground"
    >
      <span>
        {extensionVersion ? `Extension v${extensionVersion}` : "Extension"}
      </span>
      {daemonVersion && <span>Server v{daemonVersion}</span>}
    </div>
  );
}

/**
 * This browser profile's name, which agents see when several browsers or profiles are connected. Empty unsets it
 */
function LabelSetting({
  label,
  onSave,
}: {
  label: string | null;
  onSave: (label: string | null) => void;
}) {
  const [value, setValue] = useState(label ?? "");
  const unchanged = normalizeBrowserLabel(value) === label;

  const save = (event: FormEvent) => {
    event.preventDefault();
    // Shows what's saved: trimmed and capped
    const normalized = normalizeBrowserLabel(value);
    setValue(normalized ?? "");
    onSave(normalized);
  };

  return (
    <form onSubmit={save} className="space-y-2">
      <label htmlFor="settings-label" className="block font-medium">
        Browser name
      </label>
      <div className="flex gap-2">
        <input
          id="settings-label"
          className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          placeholder="e.g. Work"
          autoComplete="off"
          value={value}
          aria-describedby="settings-label-help"
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" variant="outline" disabled={unchanged}>
          Save
        </Button>
      </div>
      <p id="settings-label-help" className="text-xs text-muted-foreground">
        Names this browser to AI agents when several browsers or profiles are
        connected.
      </p>
    </form>
  );
}

/**
 * The port of a server started with `--port`: the default port (`RELAY_PORTS`) is tried while it's empty
 */
function PortSetting({
  relayPort,
  onSave,
}: {
  relayPort: number | null;
  onSave: (port: number | null) => void;
}) {
  const [value, setValue] = useState(relayPort?.toString() ?? "");
  const [invalid, setInvalid] = useState(false);

  const save = (event: FormEvent) => {
    event.preventDefault();
    const text = value.trim();
    if (text === "") {
      onSave(null);
      return;
    }
    const port = Number(text);
    if (!/^\d+$/.test(text) || !isValidRelayPort(port)) {
      setInvalid(true);
      return;
    }
    onSave(port);
  };

  return (
    <form onSubmit={save} className="space-y-2">
      <label htmlFor="settings-port" className="block font-medium">
        Server port
      </label>
      <div className="flex gap-2">
        <input
          id="settings-port"
          className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive"
          inputMode="numeric"
          placeholder={RELAY_PORTS.join(", ")}
          value={value}
          aria-invalid={invalid}
          aria-describedby="settings-port-help"
          onChange={(event) => {
            setValue(event.target.value);
            setInvalid(false);
          }}
        />
        <Button type="submit" variant="outline">
          Save
        </Button>
      </div>
      <p
        id="settings-port-help"
        className={`text-xs ${invalid ? "text-destructive" : "text-muted-foreground"}`}
      >
        {invalid
          ? "Enter a port from 1024 to 65535, other than 9009."
          : "Only if the server uses a custom port (--port or BROWSERMCP_PORT). Leave empty for the default ports (9010–9012)."}
      </p>
      {relayPort !== null && (
        <Button
          type="button"
          variant="link"
          size="inline"
          onClick={() => onSave(null)}
        >
          Use default port
        </Button>
      )}
    </form>
  );
}

/**
 * Configures what happens when an AI task session ends or stays idle. User-owned tabs are never closed automatically.
 */
function CleanupSetting({
  cleanupPolicy,
  onPatch,
}: {
  cleanupPolicy: CleanupPolicy;
  onPatch: (patch: Partial<CleanupPolicy>) => void;
}) {
  const [preset, setPreset] = useState<IdleTimeoutPreset>(() =>
    presetFromIdleMinutes(cleanupPolicy.idleTimeoutMinutes),
  );
  const [customMinutes, setCustomMinutes] = useState(
    () => cleanupPolicy.idleTimeoutMinutes?.toString() ?? "",
  );
  const [invalidCustom, setInvalidCustom] = useState(false);

  useEffect(() => {
    const nextPreset = presetFromIdleMinutes(cleanupPolicy.idleTimeoutMinutes);
    setPreset((current) =>
      current === "custom" && nextPreset === "custom" ? current : nextPreset,
    );
    setCustomMinutes(cleanupPolicy.idleTimeoutMinutes?.toString() ?? "");
    setInvalidCustom(false);
  }, [cleanupPolicy.idleTimeoutMinutes]);

  const handleActionChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const onSessionEnd = event.target.value as SessionCleanupAction;
    onPatch({ onSessionEnd });
  };

  const handlePresetChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const nextPreset = event.target.value as IdleTimeoutPreset;
    setPreset(nextPreset);
    setInvalidCustom(false);
    const nextMinutes = idleMinutesFromPreset(nextPreset);
    if (nextMinutes === "custom") {
      setCustomMinutes(cleanupPolicy.idleTimeoutMinutes?.toString() ?? "45");
      return;
    }
    onPatch({ idleTimeoutMinutes: nextMinutes });
  };

  const saveCustomMinutes = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseCustomIdleMinutes(customMinutes);
    if (parsed === null) {
      setInvalidCustom(true);
      return;
    }
    setInvalidCustom(false);
    onPatch({ idleTimeoutMinutes: parsed });
  };

  return (
    <section aria-labelledby="settings-session-cleanup" className="space-y-2.5">
      <h2 id="settings-session-cleanup" className="font-medium">
        Session Cleanup
      </h2>

      <div className="space-y-1.5">
        <label
          htmlFor="settings-cleanup-action"
          className="block text-xs font-medium text-muted-foreground"
        >
          On session end
        </label>
        <Select
          id="settings-cleanup-action"
          data-testid="cleanup-action-select"
          value={cleanupPolicy.onSessionEnd}
          onChange={handleActionChange}
        >
          {CLEANUP_ACTION_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="settings-idle-timeout"
          className="block text-xs font-medium text-muted-foreground"
        >
          Auto-reclaim idle
        </label>
        <Select
          id="settings-idle-timeout"
          data-testid="idle-timeout-select"
          value={preset}
          onChange={handlePresetChange}
        >
          {IDLE_PRESET_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
      </div>

      {preset === "custom" && (
        <form onSubmit={saveCustomMinutes} className="space-y-1.5">
          <div className="flex gap-2">
            <input
              id="settings-idle-timeout-custom"
              data-testid="idle-timeout-custom"
              type="number"
              min={1}
              max={MAX_IDLE_TIMEOUT_MINUTES}
              step={1}
              inputMode="numeric"
              placeholder="Minutes (1–1440)"
              aria-label="Custom idle timeout minutes"
              aria-invalid={invalidCustom}
              aria-describedby="settings-idle-timeout-help"
              className="h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive"
              value={customMinutes}
              onChange={(event) => {
                setCustomMinutes(event.target.value);
                setInvalidCustom(false);
              }}
            />
            <Button type="submit" variant="outline">
              Save
            </Button>
          </div>
          {invalidCustom && (
            <p
              id="settings-idle-timeout-help"
              className="text-xs text-destructive"
            >
              Enter whole minutes from 1 to {MAX_IDLE_TIMEOUT_MINUTES}.
            </p>
          )}
        </form>
      )}

      <p className="text-xs text-muted-foreground">
        User-opened or manually grouped tabs are never closed automatically.
      </p>
    </section>
  );
}
