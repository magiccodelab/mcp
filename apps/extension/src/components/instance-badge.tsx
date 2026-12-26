import type { DefaultInstanceState } from "@browsermcp/extension-core/popup";

import { Button, CopyButton } from "./ui";

export function formatDefaultInstanceSummary(
  defaultInstance: DefaultInstanceState,
): string {
  const id = defaultInstance.defaultInstanceId;
  if (!id) {
    return "";
  }
  const matchedName =
    defaultInstance.defaultBrowserName?.trim() ||
    defaultInstance.connectedInstances
      ?.find((item) => item.instanceId === id)
      ?.name?.trim() ||
    "";
  const base =
    matchedName && matchedName !== id ? `${matchedName} (${id})` : id;
  return defaultInstance.defaultOnline === false ? `${base} (offline)` : base;
}

/**
 * Compact display of this browser profile's fixed `instance-xxxxxx` ID (plus optional user label), 1-click copy, and global unique default browser instance controls when connected.
 */
export function InstanceBadge({
  instanceId,
  label,
  defaultInstance,
  connected = false,
  onSetDefault,
  className = "",
}: {
  instanceId: string;
  label?: string | null;
  defaultInstance?: DefaultInstanceState | null;
  connected?: boolean;
  onSetDefault?: (instanceId: string | null) => void;
  className?: string;
}) {
  const currentDefaultId = defaultInstance?.defaultInstanceId ?? null;
  const isCurrentDefault = currentDefaultId === instanceId;
  const hasOtherDefault =
    currentDefaultId !== null && currentDefaultId !== instanceId;
  const connectedInstances = defaultInstance?.connectedInstances ?? [];
  const onlineCount = connectedInstances.length;
  const onlineTitle = connectedInstances
    .map((item) =>
      item.name && item.name !== item.instanceId
        ? `${item.name} (${item.instanceId})`
        : item.instanceId,
    )
    .join(", ");
  const showDefaultControls = Boolean(
    onSetDefault && (connected || currentDefaultId !== null),
  );

  return (
    <div
      className={`flex flex-col gap-1.5 border-b bg-muted/35 px-4 py-1.5 ${className}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-[11px] font-medium text-muted-foreground">
            {label ? label : "Instance"}
          </span>
          <code
            data-testid="instance-id"
            title={instanceId}
            className="truncate rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground"
          >
            {instanceId}
          </code>
          {isCurrentDefault && (
            <span
              data-testid="default-instance-badge"
              className="shrink-0 rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success"
            >
              Default
            </span>
          )}
          {onlineCount > 0 && (
            <span
              data-testid="connected-instances-count"
              title={onlineTitle}
              className="shrink-0 rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
            >
              {onlineCount} online
            </span>
          )}
        </div>
        <CopyButton
          data-testid="copy-instance-id"
          value={instanceId}
          label="Copy"
          copiedLabel="Copied"
          variant="outline"
          size="sm"
          aria-label={`Copy instance ID ${instanceId}`}
          className="h-6 px-2 text-[11px]"
        />
      </div>

      {showDefaultControls && (
        <div className="flex items-center justify-between gap-2 text-[11px]">
          {isCurrentDefault ? (
            <>
              <span className="min-w-0 truncate text-muted-foreground">
                Global default browser
              </span>
              <Button
                type="button"
                variant="link"
                size="inline"
                data-testid="clear-default-instance"
                onClick={() => onSetDefault?.(null)}
                className="shrink-0 text-[11px]"
              >
                Clear default
              </Button>
            </>
          ) : hasOtherDefault && defaultInstance ? (
            <>
              <span
                data-testid="other-default-instance"
                title={`Default: ${formatDefaultInstanceSummary(defaultInstance)}`}
                className="min-w-0 truncate text-muted-foreground"
              >
                Default: {formatDefaultInstanceSummary(defaultInstance)}
              </span>
              {connected && (
                <Button
                  type="button"
                  variant="link"
                  size="inline"
                  data-testid="set-default-instance"
                  onClick={() => onSetDefault?.(instanceId)}
                  className="shrink-0 text-[11px]"
                >
                  Set as default
                </Button>
              )}
            </>
          ) : (
            <>
              <span className="min-w-0 truncate text-muted-foreground">
                No default browser set
              </span>
              <Button
                type="button"
                variant="link"
                size="inline"
                data-testid="set-default-instance"
                onClick={() => onSetDefault?.(instanceId)}
                className="shrink-0 text-[11px]"
              >
                Set as default
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
