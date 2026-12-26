/**
 * Formats command execution outcomes for both MCP (`CallToolResult`)
 * and CLI (`CliRunResult` with `exitCode: 0 | 1 | 2`).
 */
import type {
  CallToolResult,
  ImageContent,
  TextContent,
} from "@modelcontextprotocol/sdk/types.js";

import { RESPONSE_CAP } from "@/commands/output";
import type {
  CliImageRef,
  CliPageInfo,
  CliRunResult,
  CliStepResult,
  InstanceResolutionSource,
} from "@/contracts";

/** Room kept in the MCP response for status lines, the trailer, and notices */
export const STATUS_RESERVE = 2_000;

export type ExecutedStep = {
  step: number;
  command: string;
  ok: boolean;
  printed: string[];
  notes: string[];
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  recoveryHint?: string;
  savedPath?: string;
  bytes?: number;
  truncated?: boolean;
  totalChars?: number;
  itemCount?: number;
};

export type RunOutcome = {
  ok: boolean;
  exitCode: 0 | 1 | 2;
  sessionId: string;
  instanceId?: string;
  instanceLabel?: string;
  instanceSource?: InstanceResolutionSource;
  /** Concise instance awareness header (emitted on first hit, switch, fallback, or multi-browser) */
  instanceHeader?: string | null;
  steps: ExecutedStep[];
  totalSteps: number;
  startPage: CliPageInfo | null;
  endPage: CliPageInfo | null;
  pausedNotice: string | null;
  images: CliImageRef[];
  stoppedBy?: string | null;
  /** Pre-flight or connection-level error (when steps did not execute) */
  error?: string;
  errorCode?: string;
  retryable?: boolean;
  recoveryHint?: string;
  /** Line index / step index whose `→ url` note duplicates the Page trailer */
  urlNote?: { stepIndex: number; note: string; url: string } | null;
};

export function formatMcpResult(outcome: RunOutcome): CallToolResult {
  if (
    outcome.error &&
    outcome.steps.every((s) => !s.ok && s.printed.length === 0)
  ) {
    return {
      content: [{ type: "text", text: outcome.error }],
      isError: true,
    };
  }

  const out: string[] = [];
  if (outcome.instanceHeader) {
    out.push(outcome.instanceHeader);
  }
  const stepLineIndices = new Map<number, number>();
  let budget = RESPONSE_CAP - STATUS_RESERVE;

  const pushPrinted = (printed: string[]) => {
    if (!printed.length) return;
    const text = printed.join("\n");
    if (text.length <= budget) {
      out.push(text);
      budget -= text.length + 1;
      return;
    }
    const hint = `the response is capped at ${RESPONSE_CAP} characters; read less per call, use --max all (up to 75,000), or use --path <file> / --save to export completely`;
    const room = budget - hint.length - 40;
    out.push(
      room > 200
        ? `${text.slice(0, room)}\n… cut at ${room} of ${text.length} characters: ${hint}`
        : `… ${text.length} characters left out: ${hint}`,
    );
    budget = 0;
  };

  for (let i = 0; i < outcome.steps.length; i++) {
    const step = outcome.steps[i];
    if (step.ok) {
      stepLineIndices.set(i, out.length);
      out.push(
        `✓ ${step.command}${step.notes.length ? ` — ${step.notes.join("; ")}` : ""}`,
      );
      pushPrinted(step.printed);
    } else {
      pushPrinted(step.printed);
      out.push(
        `✗ step ${step.step}: ${step.command} — ${step.error ?? "Failed"}`,
      );
    }
  }

  const last = outcome.steps.at(-1);
  if (last && last.step < outcome.totalSteps) {
    out.push(
      ...notRunLines(
        last.step,
        outcome.totalSteps,
        outcome.stoppedBy ?? undefined,
      ),
    );
  }

  const end = outcome.endPage;
  const start = outcome.startPage;
  const failed = !outcome.ok;
  if (
    end &&
    (failed ||
      !start ||
      start.tabId !== end.tabId ||
      start.url !== end.url ||
      start.title !== end.title)
  ) {
    out.push(
      `Page: ${end.url} — ${JSON.stringify(truncateTitle(end.title, 200))}`,
    );
    if (outcome.urlNote?.url === end.url) {
      const lineIdx = stepLineIndices.get(outcome.urlNote.stepIndex);
      if (lineIdx !== undefined) {
        out[lineIdx] = out[lineIdx]
          .replace(`; ${outcome.urlNote.note}`, "")
          .replace(` — ${outcome.urlNote.note}`, "");
      }
    }
  }

  if (outcome.pausedNotice) out.push(outcome.pausedNotice);

  const images: ImageContent[] = outcome.images.map((img) => ({
    type: "image",
    data: img.data,
    mimeType: img.mimeType,
  }));
  const content: (TextContent | ImageContent)[] = [
    { type: "text", text: out.join("\n") },
    ...images,
  ];
  return { content, ...(failed ? { isError: true } : {}) };
}

export function formatCliResult(outcome: RunOutcome): CliRunResult {
  const steps: CliStepResult[] = outcome.steps.map((s) => {
    const output = s.printed.length ? s.printed.join("\n") : undefined;
    return {
      step: s.step,
      command: s.command,
      ok: s.ok,
      ...(output !== undefined ? { output } : {}),
      ...(s.notes.length ? { notes: s.notes } : {}),
      ...(s.error !== undefined ? { error: s.error } : {}),
      ...(s.errorCode !== undefined ? { errorCode: s.errorCode } : {}),
      ...(s.retryable !== undefined ? { retryable: s.retryable } : {}),
      ...(s.recoveryHint !== undefined ? { recoveryHint: s.recoveryHint } : {}),
      ...(s.savedPath !== undefined ? { savedPath: s.savedPath } : {}),
      ...(s.bytes !== undefined ? { bytes: s.bytes } : {}),
      ...(s.truncated !== undefined ? { truncated: s.truncated } : {}),
      ...(s.totalChars !== undefined ? { totalChars: s.totalChars } : {}),
      ...(s.itemCount !== undefined ? { itemCount: s.itemCount } : {}),
    };
  });

  const firstFailed = outcome.steps.find((s) => !s.ok);
  const firstError = outcome.error ?? firstFailed?.error;
  const errorCode = outcome.errorCode ?? firstFailed?.errorCode;
  const retryable = outcome.retryable ?? firstFailed?.retryable;
  const recoveryHint = outcome.recoveryHint ?? firstFailed?.recoveryHint;

  return {
    ok: outcome.ok,
    sessionId: outcome.sessionId,
    ...(outcome.instanceId ? { instanceId: outcome.instanceId } : {}),
    ...(outcome.instanceLabel ? { instanceLabel: outcome.instanceLabel } : {}),
    ...(outcome.instanceSource
      ? { instanceSource: outcome.instanceSource }
      : {}),
    steps,
    ...(outcome.endPage ? { page: outcome.endPage } : {}),
    ...(outcome.pausedNotice ? { pausedNotice: outcome.pausedNotice } : {}),
    ...(outcome.images.length ? { images: outcome.images } : {}),
    ...(firstError !== undefined ? { error: firstError } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(recoveryHint !== undefined ? { recoveryHint } : {}),
    exitCode: outcome.exitCode,
  };
}

export function errorOutcome(
  sessionId: string,
  error: string,
  exitCode: 1 | 2,
  instanceId?: string,
  steps: ExecutedStep[] = [],
  meta?: { errorCode?: string; retryable?: boolean; recoveryHint?: string },
): RunOutcome {
  return {
    ok: false,
    exitCode,
    sessionId,
    instanceId,
    steps,
    totalSteps: steps.length,
    startPage: null,
    endPage: null,
    pausedNotice: null,
    images: [],
    error,
    ...(meta?.errorCode ? { errorCode: meta.errorCode } : {}),
    ...(meta?.retryable !== undefined ? { retryable: meta.retryable } : {}),
    ...(meta?.recoveryHint ? { recoveryHint: meta.recoveryHint } : {}),
  };
}

export function notRunLines(
  step: number,
  total: number,
  reason?: string,
): string[] {
  if (step >= total) return [];
  const range =
    step + 1 === total ? `Step ${total}` : `Steps ${step + 1}–${total}`;
  return [`${range} not run${reason ? ` (${reason})` : ""}`];
}

function truncateTitle(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
