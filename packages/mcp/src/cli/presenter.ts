import type {
  BrowserSummary,
  CliRunResult,
  DefaultInstanceRecord,
  ResolvedDefaultBrowser,
  SessionSummary,
} from "@/contracts";

export type OutputMode = "text" | "quiet" | "json";

export type PresentedOutput = {
  stdout: string;
  stderr: string;
  exitCode: 0 | 1 | 2;
};

export function resolveOutputMode(options: {
  json?: boolean;
  quiet?: boolean;
}): OutputMode {
  if (options.json) return "json";
  if (options.quiet) return "quiet";
  return "text";
}

export function presentError(
  message: string,
  exitCode: 1 | 2,
  mode: OutputMode,
  extra?: {
    sessionId?: string;
    instanceId?: string;
    errorCode?: string;
    retryable?: boolean;
    recoveryHint?: string;
  },
): PresentedOutput {
  if (mode === "json") {
    return {
      stdout: JSON.stringify({
        ok: false,
        ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
        ...(extra?.instanceId ? { instanceId: extra.instanceId } : {}),
        steps: [],
        error: message,
        ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra?.retryable !== undefined
          ? { retryable: extra.retryable }
          : {}),
        ...(extra?.recoveryHint ? { recoveryHint: extra.recoveryHint } : {}),
        exitCode,
      }),
      stderr: "",
      exitCode,
    };
  }
  return {
    stdout: "",
    stderr: extra?.recoveryHint
      ? `✗ ${message}\n  Hint: ${extra.recoveryHint}`
      : `✗ ${message}`,
    exitCode,
  };
}

export function presentMeta(
  data: {
    json: unknown;
    text: string;
    quiet?: string;
    ok?: boolean;
    exitCode?: 0 | 1 | 2;
  },
  mode: OutputMode,
): PresentedOutput {
  const ok = data.ok ?? true;
  const exitCode = data.exitCode ?? (ok ? 0 : 1);
  if (mode === "json") {
    return {
      stdout: JSON.stringify(data.json),
      stderr: "",
      exitCode,
    };
  }
  if (mode === "quiet") {
    const out = data.quiet ?? "";
    return {
      stdout: ok ? out : "",
      stderr: ok ? "" : data.text,
      exitCode,
    };
  }
  return {
    stdout: ok ? data.text : "",
    stderr: ok ? "" : data.text,
    exitCode,
  };
}

export function presentRunResult(
  result: CliRunResult,
  mode: OutputMode,
): PresentedOutput {
  if (mode === "json") {
    return {
      stdout: JSON.stringify(result),
      stderr: "",
      exitCode: result.exitCode,
    };
  }

  if (mode === "quiet") {
    const outputs: string[] = [];
    const errLines: string[] = [];
    for (const step of result.steps) {
      if (step.savedPath) {
        outputs.push(step.savedPath);
      } else if (step.output?.trimEnd()) {
        outputs.push(step.output.trimEnd());
      }
      if (step.truncated) {
        const total =
          typeof step.totalChars === "number"
            ? ` (total ${step.totalChars} chars)`
            : "";
        errLines.push(
          `⚠ step ${step.step} (${step.command}) truncated${total}; pass --full or --path <file>`,
        );
      }
    }
    if (result.images?.length) {
      for (const image of result.images) {
        if (!image.savedPath) {
          errLines.push(
            `[image ${image.mimeType}; pass --path <file> to save]`,
          );
        }
      }
    }
    if (result.pausedNotice) {
      errLines.push(`⚠ ${result.pausedNotice}`);
    }
    const failedStep = result.steps.find((step) => !step.ok);
    const error = result.error ?? failedStep?.error;
    if (!result.ok && error) {
      errLines.push(`✗ ${error}`);
    }
    return {
      stdout: outputs.join("\n"),
      stderr: errLines.join("\n"),
      exitCode: result.exitCode,
    };
  }

  const outLines: string[] = [];
  const errLines: string[] = [];
  let printedFailedError = false;

  for (const step of result.steps) {
    const notes = step.notes?.length ? ` — ${step.notes.join("; ")}` : "";
    const line = `${step.ok ? "✓" : "✗"} ${step.command}${notes}`;
    if (step.ok) {
      outLines.push(line);
      if (step.output) {
        outLines.push(step.output.trimEnd());
      } else if (step.savedPath) {
        const sizeLabel =
          typeof step.bytes === "number" ? `${step.bytes} bytes` : "file";
        outLines.push(`Saved ${sizeLabel} to ${step.savedPath}`);
      }
      if (
        step.truncated &&
        !(
          step.output?.includes("… cut at ") ||
          step.output?.includes("earlier characters cut")
        )
      ) {
        const total =
          typeof step.totalChars === "number"
            ? ` of ${step.totalChars} chars`
            : "";
        outLines.push(
          `[truncated${total}; use --full or --path <file> for complete output]`,
        );
      }
    } else {
      errLines.push(line);
      if (step.error) {
        errLines.push(`  ${step.error}`);
        if (step.error === result.error) {
          printedFailedError = true;
        }
      }
    }
  }

  if (result.images?.length) {
    for (const image of result.images) {
      if (!image.savedPath) {
        outLines.push(`[image ${image.mimeType}; pass --path <file> to save]`);
      }
    }
  }

  if (result.page) {
    const title = result.page.title ? `${result.page.title} — ` : "";
    outLines.push(
      `Page: ${title}${result.page.url} (tab ${result.page.tabId})`,
    );
  }

  if (result.instanceId && (result.instanceLabel || result.instanceSource)) {
    const label = result.instanceLabel ? ` (${result.instanceLabel})` : "";
    const source = result.instanceSource ? ` [${result.instanceSource}]` : "";
    outLines.push(`Instance: ${result.instanceId}${label}${source}`);
  }

  if (result.pausedNotice) {
    outLines.push(`Note: ${result.pausedNotice}`);
  }

  if (!result.ok && result.error && !printedFailedError) {
    errLines.push(`✗ ${result.error}`);
  }
  if (!result.ok && result.recoveryHint) {
    errLines.push(`  Hint: ${result.recoveryHint}`);
  }

  return {
    stdout: outLines.join("\n"),
    stderr: errLines.join("\n"),
    exitCode: result.exitCode,
  };
}

export function formatSessionList(
  sessions: SessionSummary[],
  activeSessionId?: string,
): string {
  if (sessions.length === 0) {
    return "(no active sessions)";
  }
  return sessions
    .map((session) => {
      const marker = session.id === activeSessionId ? "*" : " ";
      const instance = session.instanceId
        ? `instance=${session.instanceId}`
        : "instance=default";
      const idleSec = Math.round(session.idleMs / 1000);
      return `${marker} ${session.id}  [${session.kind}${session.persistent ? ",persistent" : ""}]  ${instance}  tabs=${session.tabs.length}  idle=${idleSec}s`;
    })
    .join("\n");
}

export function formatSessionInfo(session: SessionSummary): string {
  const instanceDisplay = session.instanceId
    ? `${session.instanceId}${session.instanceLabel ? ` (${session.instanceLabel})` : ""}${session.instanceSource ? ` [${session.instanceSource}]` : ""}`
    : "(default)";
  const lines = [
    `Session: ${session.id} (${session.kind}, ${session.persistent ? "persistent" : "transient"})`,
    `Instance: ${instanceDisplay}`,
    `Current tab: ${session.currentTabId ?? "(none)"}`,
    `Tabs (${session.tabs.length}): ${
      session.tabs.length
        ? session.tabs.map((t) => `${t.tabId}:${t.origin}`).join(", ")
        : "(none)"
    }`,
  ];
  return lines.join("\n");
}

export type FormatInstanceListOptions = {
  currentInstanceId?: string;
  defaultInstance?: DefaultInstanceRecord;
  resolvedDefault?: ResolvedDefaultBrowser | null;
  verbose?: boolean;
};

export function formatInstanceList(
  instances: BrowserSummary[],
  options?: FormatInstanceListOptions,
): string {
  const persistedDefaultId = options?.defaultInstance?.instanceId ?? null;
  if (instances.length === 0) {
    const base =
      "No browser connected. Open Chrome with the Browser MCP extension enabled.";
    if (persistedDefaultId) {
      const defName = options?.defaultInstance?.browserName
        ? ` (${options.defaultInstance.browserName})`
        : "";
      return `${base}\nGlobal default: ${persistedDefaultId}${defName} (offline)`;
    }
    return base;
  }

  const lines = instances.map((instance) => {
    const isGlobalDefault =
      Boolean(instance.isDefault) ||
      (persistedDefaultId !== null &&
        instance.instanceId === persistedDefaultId);
    const isCurrent = Boolean(
      options?.currentInstanceId &&
      (instance.instanceId === options.currentInstanceId ||
        instance.id === options.currentInstanceId),
    );
    const state = !instance.connected
      ? "disconnected"
      : instance.pairing === "pending"
        ? "pending-allow"
        : instance.paused
          ? "paused"
          : "ready";

    const tags: string[] = [];
    if (isGlobalDefault) tags.push("★ default");
    if (isCurrent) tags.push("● current");

    const marker = isGlobalDefault
      ? "★"
      : isCurrent
        ? "●"
        : instance.default
          ? "*"
          : " ";
    const suffix = tags.length > 0 ? `  [${tags.join(", ")}]` : "";
    const telemetry: string[] = [];
    if (options?.verbose) {
      if (typeof instance.windowCount === "number") {
        telemetry.push(`windows=${instance.windowCount}`);
      }
      if (typeof instance.inFlightRequests === "number") {
        telemetry.push(`inFlight=${instance.inFlightRequests}`);
      }
      if (typeof instance.attachedTabCount === "number") {
        telemetry.push(`attached=${instance.attachedTabCount}`);
      }
      if (typeof instance.reconnectCount === "number") {
        telemetry.push(`reconnects=${instance.reconnectCount}`);
      }
      if (typeof instance.lastPingRttMs === "number") {
        telemetry.push(`rtt=${Math.round(instance.lastPingRttMs)}ms`);
      }
    }
    const telemetryStr = telemetry.length > 0 ? `  ${telemetry.join(" ")}` : "";
    return `${marker} ${instance.instanceId}  ${JSON.stringify(instance.label)}  ${state}  tabs=${instance.tabs}${telemetryStr}${suffix}`;
  });

  if (persistedDefaultId) {
    const matched = instances.find(
      (item) => item.instanceId === persistedDefaultId,
    );
    const defaultOnline =
      options?.defaultInstance?.online !== undefined
        ? options.defaultInstance.online
        : Boolean(matched?.usable);
    if (!defaultOnline) {
      const defName = options?.defaultInstance?.browserName ?? matched?.label;
      const fallbackBrowser =
        options?.resolvedDefault?.source === "fallback"
          ? options.resolvedDefault
          : instances.find((item) => item.default && item.usable);
      const fallbackDesc = fallbackBrowser
        ? "instanceId" in fallbackBrowser && fallbackBrowser.instanceId
          ? `${fallbackBrowser.instanceId}${
              "label" in fallbackBrowser && fallbackBrowser.label
                ? ` (${fallbackBrowser.label})`
                : "name" in fallbackBrowser && fallbackBrowser.name
                  ? ` (${fallbackBrowser.name})`
                  : ""
            }`
          : "browserId" in fallbackBrowser
            ? fallbackBrowser.browserId
            : ""
        : "";
      lines.push(
        `Note: global default ${persistedDefaultId}${defName ? ` (${defName})` : ""} is offline${
          fallbackDesc
            ? `; falling back to ${fallbackDesc}`
            : "; no usable fallback browser connected"
        }.`,
      );
    }
  }

  return lines.join("\n");
}

export function formatDefaultInstance(
  defaultInstance: DefaultInstanceRecord,
  instances?: BrowserSummary[],
): string {
  if (!defaultInstance.instanceId) {
    const autoTarget = instances?.find((item) => item.default && item.usable);
    const autoHint = autoTarget
      ? ` (currently ${autoTarget.instanceId} (${autoTarget.label}))`
      : "";
    return `Global default: (none) — new sessions use the active or first connected browser${autoHint}`;
  }
  const matched = instances?.find(
    (item) => item.instanceId === defaultInstance.instanceId,
  );
  const name = defaultInstance.browserName ?? matched?.label ?? null;
  const online =
    defaultInstance.online !== undefined
      ? defaultInstance.online
      : Boolean(matched?.usable);
  const status = online ? "online" : "offline";
  const by = defaultInstance.updatedBy
    ? `, set via ${defaultInstance.updatedBy}`
    : "";
  const lines = [
    `★ Global default: ${defaultInstance.instanceId}${name ? ` (${name})` : ""} [${status}${by}]`,
  ];
  if (!online) {
    const fallback = instances?.find((item) => item.default && item.usable);
    if (fallback) {
      lines.push(
        `Note: global default is offline; new sessions fall back to ${fallback.instanceId} (${fallback.label}).`,
      );
    } else {
      lines.push(
        "Note: global default is offline and no fallback browser is currently usable.",
      );
    }
  }
  return lines.join("\n");
}
