import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  CLEANUP_ACTION_OPTIONS,
  IDLE_PRESET_OPTIONS,
  createCleanupPolicyQueue,
  idleMinutesFromPreset,
  parseCustomIdleMinutes,
  presetFromIdleMinutes,
} from "./cleanup-policy-helpers";
import { formatDefaultInstanceSummary, InstanceBadge } from "./instance-badge";
import { Alert, Button, CopyButton, Select } from "./ui";

describe("cleanup policy helpers", () => {
  it("maps preset idle minutes to and from dropdown presets", () => {
    expect(presetFromIdleMinutes(null)).toBe("off");
    expect(presetFromIdleMinutes(5)).toBe("5m");
    expect(presetFromIdleMinutes(15)).toBe("15m");
    expect(presetFromIdleMinutes(30)).toBe("30m");
    expect(presetFromIdleMinutes(60)).toBe("60m");
    expect(presetFromIdleMinutes(45)).toBe("custom");
    expect(presetFromIdleMinutes(1)).toBe("custom");

    expect(idleMinutesFromPreset("off")).toBeNull();
    expect(idleMinutesFromPreset("5m")).toBe(5);
    expect(idleMinutesFromPreset("15m")).toBe(15);
    expect(idleMinutesFromPreset("30m")).toBe(30);
    expect(idleMinutesFromPreset("60m")).toBe(60);
    expect(idleMinutesFromPreset("custom")).toBe("custom");
  });

  it("validates custom idle minutes within 1..1440", () => {
    expect(parseCustomIdleMinutes("1")).toBe(1);
    expect(parseCustomIdleMinutes(" 45 ")).toBe(45);
    expect(parseCustomIdleMinutes("1440")).toBe(1440);

    expect(parseCustomIdleMinutes("")).toBeNull();
    expect(parseCustomIdleMinutes("0")).toBeNull();
    expect(parseCustomIdleMinutes("-5")).toBeNull();
    expect(parseCustomIdleMinutes("1441")).toBeNull();
    expect(parseCustomIdleMinutes("12.5")).toBeNull();
    expect(parseCustomIdleMinutes("abc")).toBeNull();
  });

  it("exposes expected cleanup action and preset options", () => {
    expect(CLEANUP_ACTION_OPTIONS.map((o) => o.value)).toEqual([
      "close-ai-tabs",
      "ungroup-only",
      "keep",
    ]);
    expect(IDLE_PRESET_OPTIONS.map((o) => o.value)).toEqual([
      "off",
      "5m",
      "15m",
      "30m",
      "60m",
      "custom",
    ]);
  });

  it("merges and serializes back-to-back cleanup policy updates without overwriting earlier edits", async () => {
    let baseline = {
      onSessionEnd: "ungroup-only" as const,
      idleTimeoutMinutes: 15 as number | null,
    };
    const saved: Array<{
      onSessionEnd: string;
      idleTimeoutMinutes: number | null;
    }> = [];
    const resolvers: Array<() => void> = [];

    const queue = createCleanupPolicyQueue(
      () => baseline,
      (policy) =>
        new Promise<void>((resolve) => {
          saved.push(policy);
          resolvers.push(resolve);
        }),
    );

    // User or automation changes both selects rapidly before the first IPC resolves
    const first = queue.enqueue({ onSessionEnd: "close-ai-tabs" });
    const second = queue.enqueue({ idleTimeoutMinutes: 30 });
    await Promise.resolve();

    // Only the first request is in-flight; the second is queued with the merged policy
    expect(saved).toEqual([
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 15 },
    ]);
    expect(queue.getLatest()).toEqual({
      onSessionEnd: "close-ai-tabs",
      idleTimeoutMinutes: 30,
    });
    expect(queue.isPending()).toBe(true);

    resolvers[0]!();
    await first;
    // Wait a microtask for the second queued save to start
    await Promise.resolve();
    expect(saved).toEqual([
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 15 },
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 30 },
    ]);

    resolvers[1]!();
    const finalPolicy = await second;
    expect(finalPolicy).toEqual({
      onSessionEnd: "close-ai-tabs",
      idleTimeoutMinutes: 30,
    });
    expect(queue.isPending()).toBe(false);
    expect(queue.getLatest()).toBeNull();
    baseline = finalPolicy as typeof baseline;
    expect(baseline).toEqual({
      onSessionEnd: "close-ai-tabs",
      idleTimeoutMinutes: 30,
    });
  });

  it("retains the committed policy in the window after save() resolves and before refresh() finishes", async () => {
    // Baseline stays stale ("ungroup-only", 12) until refresh() resolves
    const staleBaseline = {
      onSessionEnd: "ungroup-only" as const,
      idleTimeoutMinutes: 12 as number | null,
    };
    const saved: Array<{
      onSessionEnd: string;
      idleTimeoutMinutes: number | null;
    }> = [];
    let releaseFirstRefresh!: () => void;
    let refreshCalls = 0;

    const queue = createCleanupPolicyQueue(
      () => staleBaseline,
      async (policy) => {
        saved.push(policy);
      },
      () => {
        refreshCalls += 1;
        if (refreshCalls === 1) {
          return new Promise<void>((resolve) => {
            releaseFirstRefresh = resolve;
          });
        }
        return Promise.resolve();
      },
    );

    // 1. First edit commits quickly via save(), but its trailing refresh() is still pending
    const first = queue.enqueue({ onSessionEnd: "close-ai-tabs" });
    await Promise.resolve();
    await Promise.resolve();
    expect(saved).toEqual([
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 12 },
    ]);
    expect(queue.isPending()).toBe(true);

    // 2. Second edit arrives BEFORE first refresh() resolves -> must merge onto first edit, NOT staleBaseline!
    const second = queue.enqueue({ idleTimeoutMinutes: 30 });
    releaseFirstRefresh();

    await first;
    const finalPolicy = await second;
    expect(saved).toEqual([
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 12 },
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 30 },
    ]);
    expect(finalPolicy).toEqual({
      onSessionEnd: "close-ai-tabs",
      idleTimeoutMinutes: 30,
    });
    expect(queue.isPending()).toBe(false);
    expect(queue.getLatest()).toBeNull();
  });
});

describe("dark mode CSS & UI primitives", () => {
  it("defines dark-mode destructive foreground and form color-scheme in style.css", () => {
    const css = readFileSync(
      path.resolve(import.meta.dirname, "../entrypoints/popup/style.css"),
      "utf8",
    );
    expect(css).toContain("color-scheme: light dark");
    expect(css).toContain("--destructive-foreground");
    expect(css).toContain("--color-destructive-foreground");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain(".tab-group-badge");
    expect(css).toContain(".tab-group-rail");
  });

  it("renders destructive Button with text-destructive-foreground instead of hardcoded white", () => {
    const html = renderToStaticMarkup(
      <Button variant="destructive">Stop</Button>,
    );
    expect(html).toContain("bg-destructive");
    expect(html).toContain("text-destructive-foreground");
    expect(html).not.toContain("text-white");
  });

  it("renders Select with background/foreground theme classes", () => {
    const html = renderToStaticMarkup(
      <Select data-testid="cleanup-action-select">
        <option value="close-ai-tabs">Close AI tabs</option>
      </Select>,
    );
    expect(html).toContain("bg-background");
    expect(html).toContain("text-foreground");
    expect(html).toContain('data-testid="cleanup-action-select"');
  });

  it("renders CopyButton and InstanceBadge with expected test IDs", () => {
    const copyHtml = renderToStaticMarkup(
      <CopyButton
        value="instance-abc123"
        label="Copy"
        data-testid="copy-btn"
      />,
    );
    expect(copyHtml).toContain("Copy");
    expect(copyHtml).toContain('data-testid="copy-btn"');

    const badgeHtml = renderToStaticMarkup(
      <InstanceBadge instanceId="instance-abc123" label="Work" />,
    );
    expect(badgeHtml).toContain('data-testid="instance-id"');
    expect(badgeHtml).toContain("instance-abc123");
    expect(badgeHtml).toContain('data-testid="copy-instance-id"');
    expect(badgeHtml).toContain("Work");

    const fallbackHtml = renderToStaticMarkup(
      <InstanceBadge instanceId="instance-xyz789" />,
    );
    expect(fallbackHtml).toContain("Instance");
    expect(fallbackHtml).toContain("instance-xyz789");

    // Default instance summary formatting (online, offline, and unnamed fallback)
    expect(
      formatDefaultInstanceSummary({
        defaultInstanceId: "instance-b2",
        defaultBrowserName: "Chrome 2",
        defaultOnline: true,
      }),
    ).toBe("Chrome 2 (instance-b2)");
    expect(
      formatDefaultInstanceSummary({
        defaultInstanceId: "instance-b2",
        defaultBrowserName: "Chrome 2",
        defaultOnline: false,
      }),
    ).toBe("Chrome 2 (instance-b2) (offline)");
    expect(
      formatDefaultInstanceSummary({
        defaultInstanceId: "instance-b2",
        defaultOnline: true,
      }),
    ).toBe("instance-b2");

    // InstanceBadge renders Set as default / Clear default controls based on state
    const isDefaultHtml = renderToStaticMarkup(
      <InstanceBadge
        instanceId="instance-abc123"
        label="Work"
        connected
        defaultInstance={{
          defaultInstanceId: "instance-abc123",
          defaultBrowserName: "Work",
          defaultOnline: true,
        }}
        onSetDefault={() => {}}
      />,
    );
    expect(isDefaultHtml).toContain('data-testid="default-instance-badge"');
    expect(isDefaultHtml).toContain("Clear default");

    const otherDefaultHtml = renderToStaticMarkup(
      <InstanceBadge
        instanceId="instance-abc123"
        label="Work"
        connected
        defaultInstance={{
          defaultInstanceId: "instance-other1",
          defaultBrowserName: "Personal",
          defaultOnline: true,
        }}
        onSetDefault={() => {}}
      />,
    );
    expect(otherDefaultHtml).toContain("Default: Personal (instance-other1)");
    expect(otherDefaultHtml).toContain("Set as default");
  });

  it("renders Alert destructive variant with accessible text-destructive", () => {
    const html = renderToStaticMarkup(
      <Alert variant="destructive" title="Error">
        Something failed
      </Alert>,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("text-destructive");
  });
});
