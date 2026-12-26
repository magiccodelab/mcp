/**
 * Shared resilience helpers for Chrome MV3 extension APIs:
 * - Bounded timeouts that never leak unhandled rejections from late-settling promises
 * - Exponential backoff retries for transient Chrome tab-strip / window errors
 * - Structured error metadata (propagated to daemon responses)
 */

import type { ExtensionErrorCode } from "@browsermcp/protocol";

const TRANSIENT_CHROME_ERROR_PATTERNS = [
  /tabs cannot be edited right now/i,
  /user may be dragging a tab/i,
  /dragging a tab/i,
  /no current window/i,
];

const DEFAULT_RETRY_ATTEMPTS = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 40;
const DEFAULT_CHROME_API_TIMEOUT_MS = 5_000;

export type StructuredExtensionErrorMeta = {
  errorCode: ExtensionErrorCode;
  retryable?: boolean;
  retryAfterMs?: number;
  details?: Record<string, unknown>;
};

export type StructuredExtensionError = Error &
  Partial<StructuredExtensionErrorMeta>;

export function createStructuredError(
  message: string,
  meta: StructuredExtensionErrorMeta,
): StructuredExtensionError {
  const err = new Error(message) as StructuredExtensionError;
  err.errorCode = meta.errorCode;
  if (meta.retryable !== undefined) {
    err.retryable = meta.retryable;
  }
  if (meta.retryAfterMs !== undefined) {
    err.retryAfterMs = meta.retryAfterMs;
  }
  if (meta.details !== undefined) {
    err.details = meta.details;
  }
  return err;
}

export function extractStructuredError(
  error: unknown,
): StructuredExtensionErrorMeta | null {
  if (error && typeof error === "object") {
    const candidate = error as Partial<StructuredExtensionErrorMeta>;
    if (typeof candidate.errorCode === "string" && candidate.errorCode) {
      return {
        errorCode: candidate.errorCode,
        ...(candidate.retryable !== undefined && {
          retryable: candidate.retryable,
        }),
        ...(candidate.retryAfterMs !== undefined && {
          retryAfterMs: candidate.retryAfterMs,
        }),
        ...(candidate.details !== undefined && { details: candidate.details }),
      };
    }
  }
  if (isTransientChromeError(error)) {
    return {
      errorCode: "TRANSIENT_CHROME_LOCK",
      retryable: true,
      retryAfterMs: 150,
    };
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/timed out/i.test(msg)) {
    return {
      errorCode: "TIMEOUT",
      retryable: true,
    };
  }
  if (/paused browser mcp/i.test(msg)) {
    return {
      errorCode: "PAUSED",
      retryable: false,
    };
  }
  if (/only ai-opened tabs can be closed/i.test(msg)) {
    return {
      errorCode: "USER_TAB_PROTECTED",
      retryable: false,
    };
  }
  if (/doesn't exist|no tab with id|was closed/i.test(msg)) {
    return {
      errorCode: "TAB_NOT_FOUND",
      retryable: false,
    };
  }
  if (/no window with id/i.test(msg)) {
    return {
      errorCode: "WINDOW_NOT_FOUND",
      retryable: false,
    };
  }
  if (/no group with id/i.test(msg)) {
    return {
      errorCode: "GROUP_NOT_FOUND",
      retryable: false,
    };
  }
  if (/agents can't use tab|agents can't open/i.test(msg)) {
    return {
      errorCode: "FORBIDDEN_TAB",
      retryable: false,
    };
  }
  return null;
}

export function isTransientChromeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_CHROME_ERROR_PATTERNS.some((pattern) =>
    pattern.test(message),
  );
}

/**
 * Rejects when `promise` does not settle within `ms`, while attaching a silent `.catch()`
 * to the underlying promise so late rejections never surface as `UnhandledPromiseRejection` in MV3 SW.
 */
export function withSafeTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message = `Operation timed out after ${ms}ms`,
): Promise<T> {
  // Suppress late unhandled rejections after timeout wins the race
  promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            createStructuredError(message, {
              errorCode: "TIMEOUT",
              retryable: true,
            }),
          ),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Retries transient Chrome tab-strip / window mutation errors (e.g. "Tabs cannot be edited right now")
 * with bounded exponential backoff and an optional per-attempt timeout.
 */
export async function retryTransientChromeApi<T>(
  fn: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    timeoutMs?: number;
    label?: string;
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(
    1,
    options.maxAttempts ?? DEFAULT_RETRY_ATTEMPTS,
  );
  const baseDelayMs = Math.max(
    0,
    options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHROME_API_TIMEOUT_MS;
  const label = options.label ?? "Chrome API call";

  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const pending = fn();
      return timeoutMs > 0
        ? await withSafeTimeout(
            pending,
            timeoutMs,
            `${label} timed out after ${timeoutMs}ms`,
          )
        : await pending;
    } catch (error) {
      lastError = error;
      if (!isTransientChromeError(error) || attempt + 1 >= maxAttempts) {
        if (isTransientChromeError(error)) {
          const msg = error instanceof Error ? error.message : String(error);
          throw createStructuredError(msg, {
            errorCode: "TRANSIENT_CHROME_LOCK",
            retryable: true,
            retryAfterMs: Math.max(100, baseDelayMs * 2 ** (attempt + 1)),
          });
        }
        throw error;
      }
      const delayMs = baseDelayMs * 2 ** attempt;
      if (delayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}
