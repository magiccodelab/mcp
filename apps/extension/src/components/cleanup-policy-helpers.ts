import {
  type CleanupPolicy,
  isValidIdleTimeoutMinutes,
  type SessionCleanupAction,
} from "@browsermcp/extension-core/popup";

export const IDLE_TIMEOUT_PRESETS = [
  "off",
  "5m",
  "15m",
  "30m",
  "60m",
  "custom",
] as const;

export type IdleTimeoutPreset = (typeof IDLE_TIMEOUT_PRESETS)[number];

export const CLEANUP_ACTION_OPTIONS: readonly {
  value: SessionCleanupAction;
  label: string;
}[] = [
  { value: "close-ai-tabs", label: "Close AI tabs & ungroup user tabs" },
  { value: "ungroup-only", label: "Keep all tabs, remove group" },
  { value: "keep", label: "Keep tabs & group" },
];

export const IDLE_PRESET_OPTIONS: readonly {
  value: IdleTimeoutPreset;
  label: string;
}[] = [
  { value: "off", label: "Off" },
  { value: "5m", label: "5 minutes" },
  { value: "15m", label: "15 minutes" },
  { value: "30m", label: "30 minutes" },
  { value: "60m", label: "60 minutes" },
  { value: "custom", label: "Custom (minutes)" },
];

const PRESET_TO_MINUTES: Record<
  Exclude<IdleTimeoutPreset, "custom">,
  number | null
> = {
  off: null,
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "60m": 60,
};

export function presetFromIdleMinutes(
  minutes: number | null,
): IdleTimeoutPreset {
  if (minutes === null) return "off";
  if (minutes === 5) return "5m";
  if (minutes === 15) return "15m";
  if (minutes === 30) return "30m";
  if (minutes === 60) return "60m";
  return "custom";
}

export function idleMinutesFromPreset(
  preset: IdleTimeoutPreset,
): number | null | "custom" {
  if (preset === "custom") return "custom";
  return PRESET_TO_MINUTES[preset];
}

export function parseCustomIdleMinutes(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const minutes = Number(trimmed);
  if (!isValidIdleTimeoutMinutes(minutes)) {
    return null;
  }
  return minutes;
}

/**
 * Serializes rapid cleanup-policy edits and optimistically merges each patch onto the latest in-flight policy,
 * keeping `latest` alive across both `save()` and the trailing `refresh()` so changing two controls back-to-back
 * (even in the millisecond window after `save()` resolves and before `refresh()` finishes) never reads a stale baseline.
 */
export function createCleanupPolicyQueue(
  getBaseline: () => CleanupPolicy,
  save: (policy: CleanupPolicy) => Promise<void>,
  onSettled?: (committedPolicy: CleanupPolicy) => Promise<void> | void,
) {
  let latest: CleanupPolicy | null = null;
  let pendingCount = 0;
  let chain: Promise<void> = Promise.resolve();

  return {
    enqueue(patch: Partial<CleanupPolicy>): Promise<CleanupPolicy> {
      const base = latest ?? getBaseline();
      const next: CleanupPolicy = { ...base, ...patch };
      latest = next;
      pendingCount += 1;
      const run = async (): Promise<CleanupPolicy> => {
        try {
          await save(next);
          if (pendingCount === 1 && onSettled) {
            await onSettled(next);
          }
          return next;
        } finally {
          pendingCount -= 1;
          if (pendingCount === 0) {
            latest = null;
          }
        }
      };
      const result = chain.then(run, run);
      chain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    getLatest(): CleanupPolicy | null {
      return latest;
    },
    isPending(): boolean {
      return pendingCount > 0;
    },
  };
}
