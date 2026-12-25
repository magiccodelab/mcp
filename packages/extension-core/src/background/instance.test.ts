import { beforeEach, describe, expect, it } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import { isValidInstanceId } from "@browsermcp/protocol";

import { instanceIdItem } from "../storage";
import { getOrCreateInstanceId } from "./instance";

describe("instance ID", () => {
  beforeEach(() => {
    fakeBrowser.reset();
  });

  it("creates and persists a valid instance-xxxxxx ID when none is stored", async () => {
    expect(await instanceIdItem.getValue()).toBeNull();
    const id = await getOrCreateInstanceId();
    expect(isValidInstanceId(id)).toBe(true);
    expect(id).toMatch(/^instance-[a-z0-9]{6}$/);
    expect(await instanceIdItem.getValue()).toBe(id);
  });

  it("returns the same persisted instance ID across simulated restarts", async () => {
    const first = await getOrCreateInstanceId();
    const second = await getOrCreateInstanceId();
    expect(second).toBe(first);

    // Simulate preserving local:instanceId across a service worker restart
    await instanceIdItem.setValue("instance-abc123");
    expect(await getOrCreateInstanceId()).toBe("instance-abc123");
  });

  it("replaces invalid stored instance IDs", async () => {
    for (const invalid of [
      "",
      "not-an-instance",
      "instance-short",
      "instance-ABC123",
      "instance-abc_12",
      "browser-123456",
    ]) {
      await instanceIdItem.setValue(invalid);
      const id = await getOrCreateInstanceId();
      expect(isValidInstanceId(id)).toBe(true);
      expect(id).not.toBe(invalid);
      expect(await instanceIdItem.getValue()).toBe(id);
    }
  });

  it("deduplicates concurrent calls so every caller gets the same ID", async () => {
    const ids = await Promise.all([
      getOrCreateInstanceId(),
      getOrCreateInstanceId(),
      getOrCreateInstanceId(),
    ]);
    expect(new Set(ids).size).toBe(1);
    expect(isValidInstanceId(ids[0])).toBe(true);
  });
});
