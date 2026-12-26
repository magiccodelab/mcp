/**
 * Structured HTTP error hierarchy for the Browser MCP Open API v1 and native zero-debugger backend.
 */
export class OpenApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "OpenApiError";
  }

  toResponseBody(): {
    error: { code: string; message: string; details?: unknown };
  } {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

export class ExtensionCapabilityMissingError extends OpenApiError {
  constructor(
    readonly capability: string,
    instanceLabel?: string,
  ) {
    const target = instanceLabel ? ` (${instanceLabel})` : "";
    super(
      501,
      "EXTENSION_CAPABILITY_MISSING",
      `The connected Browser MCP extension${target} does not support "${capability}". Rebuild and reload the latest Browser MCP extension in chrome://extensions.`,
      { requiredCapability: capability },
    );
    this.name = "ExtensionCapabilityMissingError";
  }
}

export class NoExtensionConnectedError extends OpenApiError {
  constructor(message = "No Browser MCP extension is connected") {
    super(503, "NO_EXTENSION_CONNECTED", message);
    this.name = "NoExtensionConnectedError";
  }
}

export class ExtensionNotPairedError extends OpenApiError {
  constructor(message: string) {
    super(503, "EXTENSION_NOT_PAIRED", message);
    this.name = "ExtensionNotPairedError";
  }
}

export class ExtensionPausedError extends OpenApiError {
  constructor(message: string) {
    super(503, "EXTENSION_PAUSED", message);
    this.name = "ExtensionPausedError";
  }
}

export class BrowserDisconnectedError extends OpenApiError {
  constructor(message: string) {
    super(503, "BROWSER_DISCONNECTED", message);
    this.name = "BrowserDisconnectedError";
  }
}

export class InstanceNotFoundError extends OpenApiError {
  constructor(selector: string) {
    super(
      404,
      "INSTANCE_NOT_FOUND",
      `No browser instance matching ${JSON.stringify(selector)}`,
    );
    this.name = "InstanceNotFoundError";
  }
}

export class TabNotFoundError extends OpenApiError {
  constructor(tabId: number) {
    super(404, "TAB_NOT_FOUND", `Tab ${tabId} was not found`);
    this.name = "TabNotFoundError";
  }
}

export class SessionNotFoundError extends OpenApiError {
  constructor(sessionId: string) {
    super(
      404,
      "SESSION_NOT_FOUND",
      `Session ${JSON.stringify(sessionId)} was not found`,
    );
    this.name = "SessionNotFoundError";
  }
}

export class UserTabProtectedError extends OpenApiError {
  constructor(tabId: number) {
    super(
      403,
      "USER_TAB_PROTECTED",
      `Tab ${tabId} is user-owned and cannot be closed by automated requests`,
      { tabId },
    );
    this.name = "UserTabProtectedError";
  }
}

export class UserWindowProtectedError extends OpenApiError {
  constructor(windowId: number, message?: string) {
    super(
      403,
      "USER_WINDOW_PROTECTED",
      message ??
        `Window ${windowId} contains user-owned tabs and cannot be closed by automated requests`,
      { windowId },
    );
    this.name = "UserWindowProtectedError";
  }
}

export class WindowNotFoundError extends OpenApiError {
  constructor(windowId: number) {
    super(404, "WINDOW_NOT_FOUND", `Window ${windowId} was not found`, {
      windowId,
    });
    this.name = "WindowNotFoundError";
  }
}

export class GroupNotFoundError extends OpenApiError {
  constructor(groupId: number) {
    super(404, "GROUP_NOT_FOUND", `Tab group ${groupId} was not found`, {
      groupId,
    });
    this.name = "GroupNotFoundError";
  }
}

export class RequestCancelledError extends OpenApiError {
  constructor(message = "Request cancelled") {
    super(408, "CANCELLED", message);
    this.name = "RequestCancelledError";
  }
}

export class NativeTimeoutError extends OpenApiError {
  constructor(message: string, details?: unknown) {
    super(504, "TIMEOUT", message, details);
    this.name = "NativeTimeoutError";
  }
}

/** Classifies raw or structured extension RPC errors into structured HTTP errors */
export function classifyExtensionError(error: unknown): OpenApiError {
  if (error instanceof OpenApiError) {
    return error;
  }
  const message = error instanceof Error ? error.message : String(error);
  const structured =
    error && typeof error === "object"
      ? (error as {
          code?: unknown;
          retryable?: unknown;
          retryAfterMs?: unknown;
          details?: unknown;
        })
      : undefined;
  const code =
    typeof structured?.code === "string" ? structured.code : undefined;
  const details =
    structured?.details && typeof structured.details === "object"
      ? (structured.details as Record<string, unknown>)
      : undefined;
  if (code) {
    switch (code) {
      case "USER_TAB_PROTECTED":
        return new OpenApiError(403, "USER_TAB_PROTECTED", message, details);
      case "USER_WINDOW_PROTECTED":
        return new OpenApiError(403, "USER_WINDOW_PROTECTED", message, details);
      case "TAB_NOT_FOUND":
        return new OpenApiError(404, "TAB_NOT_FOUND", message, details);
      case "WINDOW_NOT_FOUND":
        return new OpenApiError(404, "WINDOW_NOT_FOUND", message, details);
      case "GROUP_NOT_FOUND":
        return new OpenApiError(404, "GROUP_NOT_FOUND", message, details);
      case "TIMEOUT":
        return new NativeTimeoutError(message, details);
      case "CANCELLED":
        return new RequestCancelledError(message);
      case "PAUSED":
        return new ExtensionPausedError(message);
      case "NOT_PAIRED":
        return new ExtensionNotPairedError(message);
      case "FORBIDDEN_TAB":
        return new OpenApiError(403, "FORBIDDEN_TAB", message, details);
      case "UNSUPPORTED":
        return new OpenApiError(
          501,
          "EXTENSION_CAPABILITY_MISSING",
          message,
          details,
        );
      case "INVALID_PARAMS":
        return new OpenApiError(400, "VALIDATION_ERROR", message, details);
      case "TRANSIENT_CHROME_LOCK":
      case "BACKPRESSURE":
        return new OpenApiError(503, code, message, {
          ...details,
          retryable: true,
          ...(typeof structured?.retryAfterMs === "number"
            ? { retryAfterMs: structured.retryAfterMs }
            : {}),
        });
    }
  }
  if (
    /only ai-opened tabs can be closed|cannot close user|user-owned|user tab/i.test(
      message,
    )
  ) {
    if (/window/i.test(message)) {
      return new OpenApiError(403, "USER_WINDOW_PROTECTED", message);
    }
    return new OpenApiError(403, "USER_TAB_PROTECTED", message);
  }
  if (/no window with id|window \d+ was not found/i.test(message)) {
    return new OpenApiError(404, "WINDOW_NOT_FOUND", message);
  }
  if (/no group with id|group \d+ was not found/i.test(message)) {
    return new OpenApiError(404, "GROUP_NOT_FOUND", message);
  }
  if (
    /doesn't exist|no tab with id|tab \d+ was not found|no such tab/i.test(
      message,
    )
  ) {
    return new OpenApiError(404, "TAB_NOT_FOUND", message);
  }
  if (/timed out|didn't answer .* in time|timeout/i.test(message)) {
    return new NativeTimeoutError(message);
  }
  if (/cancelled|aborted/i.test(message)) {
    return new RequestCancelledError(message);
  }
  if (/paused Browser MCP|Click Resume/i.test(message)) {
    return new ExtensionPausedError(message);
  }
  if (/Click Allow|pairing/i.test(message)) {
    return new ExtensionNotPairedError(message);
  }
  if (/disconnected|No browser is connected/i.test(message)) {
    return new BrowserDisconnectedError(message);
  }
  if (
    /browser page|incognito|isn't in a normal window|not allowed|cannot open|can't open/i.test(
      message,
    )
  ) {
    return new OpenApiError(403, "FORBIDDEN_TAB", message);
  }
  if (/unknown request|unknown method/i.test(message)) {
    return new OpenApiError(501, "EXTENSION_CAPABILITY_MISSING", message);
  }
  return new OpenApiError(502, "EXTENSION_ERROR", message);
}
