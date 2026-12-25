import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";

import type { BrowserControl } from "./background/browser-control";
import {
  handleBrowserControlMessages,
  requirePopupSender,
  sendBrowserControlMessage,
} from "./messages";

/** The parts of `BrowserControl` the messages call */
function fakeBrowserControl() {
  return {
    getView: vi.fn(async () => ({
      paused: false,
      instanceId: "instance-abc123",
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 30 },
      sessions: [],
    })),
    stop: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    allow: vi.fn(async () => {}),
    setRelayPort: vi.fn(async () => {}),
    setLabel: vi.fn(async () => {}),
    setCleanupPolicy: vi.fn(async () => {}),
    setDefaultInstance: vi.fn(async () => {}),
    switchToTab: vi.fn(async () => {}),
    connection: { connectNow: vi.fn() },
  };
}

describe("browser control's messages", () => {
  let removeListener: (() => void) | undefined;

  beforeEach(() => {
    fakeBrowser.reset();
  });

  afterEach(() => {
    removeListener?.();
  });

  it("answers the popup's messages", async () => {
    const control = fakeBrowserControl();
    removeListener = handleBrowserControlMessages(
      control as unknown as BrowserControl,
    );

    await expect(
      sendBrowserControlMessage("getBrowserControl"),
    ).resolves.toEqual({
      paused: false,
      instanceId: "instance-abc123",
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 30 },
      sessions: [],
    });
    await sendBrowserControlMessage("ping");
    expect(control.connection.connectNow).toHaveBeenCalled();
  });

  it("does what only the popup may do only for the popup", async () => {
    const control = fakeBrowserControl();
    removeListener = handleBrowserControlMessages(
      control as unknown as BrowserControl,
    );

    // `fakeBrowser`'s messages come from no page, as a content script's might
    await expect(sendBrowserControlMessage("resumeAgents")).rejects.toThrow(
      /popup/,
    );
    expect(control.resume).not.toHaveBeenCalled();
    await expect(
      sendBrowserControlMessage("setBrowserLabel", { label: "Work" }),
    ).rejects.toThrow(/popup/);
    expect(control.setLabel).not.toHaveBeenCalled();
    await expect(
      sendBrowserControlMessage("setCleanupPolicy", {
        onSessionEnd: "keep",
        idleTimeoutMinutes: 15,
      }),
    ).rejects.toThrow(/popup/);
    expect(control.setCleanupPolicy).not.toHaveBeenCalled();
    await expect(
      sendBrowserControlMessage("setDefaultInstance", {
        instanceId: "instance-abc123",
      }),
    ).rejects.toThrow(/popup/);
    expect(control.setDefaultInstance).not.toHaveBeenCalled();
  });

  it("validates and forwards setDefaultInstance messages from the popup", async () => {
    const control = fakeBrowserControl();
    let capturedListener:
      | ((
          m: unknown,
          s: Browser.runtime.MessageSender,
          r: (res: unknown) => void,
        ) => boolean)
      | undefined;
    const spy = vi
      .spyOn(fakeBrowser.runtime.onMessage, "addListener")
      .mockImplementation((listener) => {
        capturedListener = listener as typeof capturedListener;
      });
    removeListener = handleBrowserControlMessages(
      control as unknown as BrowserControl,
    );
    spy.mockRestore();

    const popupUrl = fakeBrowser.runtime.getURL("/popup.html");
    const sendFromPopup = (input: unknown) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) => {
        capturedListener!(
          { browserControl: "setDefaultInstance", input },
          { url: popupUrl },
          (res) => resolve(res as { ok: boolean; error?: string }),
        );
      });

    expect(await sendFromPopup({ instanceId: "instance-abc123" })).toEqual({
      ok: true,
      output: undefined,
    });
    expect(control.setDefaultInstance).toHaveBeenCalledWith("instance-abc123");

    expect(await sendFromPopup({ instanceId: null })).toEqual({
      ok: true,
      output: undefined,
    });
    expect(control.setDefaultInstance).toHaveBeenCalledWith(null);

    for (const bad of [null, { instanceId: 123 }, {}]) {
      const reply = await sendFromPopup(bad);
      expect(reply.ok).toBe(false);
    }
    expect(control.setDefaultInstance).toHaveBeenCalledTimes(2);
  });

  it("validates setCleanupPolicy inputs from the popup", async () => {
    const control = fakeBrowserControl();
    let capturedListener:
      | ((
          m: unknown,
          s: Browser.runtime.MessageSender,
          r: (res: unknown) => void,
        ) => boolean)
      | undefined;
    const spy = vi
      .spyOn(fakeBrowser.runtime.onMessage, "addListener")
      .mockImplementation((listener) => {
        capturedListener = listener as typeof capturedListener;
      });
    removeListener = handleBrowserControlMessages(
      control as unknown as BrowserControl,
    );
    spy.mockRestore();

    const popupUrl = fakeBrowser.runtime.getURL("/popup.html");
    const sendFromPopup = (input: unknown) =>
      new Promise<{ ok: boolean; error?: string }>((resolve) => {
        capturedListener!(
          { browserControl: "setCleanupPolicy", input },
          { url: popupUrl },
          (res) => resolve(res as { ok: boolean; error?: string }),
        );
      });

    // Valid policies
    expect(
      await sendFromPopup({
        onSessionEnd: "ungroup-only",
        idleTimeoutMinutes: 15,
      }),
    ).toEqual({ ok: true, output: undefined });
    expect(control.setCleanupPolicy).toHaveBeenCalledWith({
      onSessionEnd: "ungroup-only",
      idleTimeoutMinutes: 15,
    });
    expect(
      await sendFromPopup({ onSessionEnd: "keep", idleTimeoutMinutes: null }),
    ).toEqual({ ok: true, output: undefined });

    // Invalid policies
    for (const bad of [
      null,
      { onSessionEnd: "delete-all", idleTimeoutMinutes: 30 },
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 0 },
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: -5 },
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 1441 },
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 12.5 },
      { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: "30" },
    ]) {
      const reply = await sendFromPopup(bad);
      expect(reply.ok).toBe(false);
    }
    expect(control.setCleanupPolicy).toHaveBeenCalledTimes(2);
  });

  it("fails without browser control (Firefox), and ping does nothing", async () => {
    removeListener = handleBrowserControlMessages(null);

    await expect(
      sendBrowserControlMessage("getBrowserControl"),
    ).rejects.toThrow(/Chromium/);
    await expect(sendBrowserControlMessage("ping")).resolves.toBeUndefined();
  });

  it("leaves other messages to the extension's own listeners", async () => {
    removeListener = handleBrowserControlMessages(
      fakeBrowserControl() as unknown as BrowserControl,
    );
    const other = vi.fn(() => false);
    fakeBrowser.runtime.onMessage.addListener(other);

    await expect(
      fakeBrowser.runtime.sendMessage({ type: "ping" }),
    ).resolves.toBeUndefined();
    await expect(
      fakeBrowser.runtime.sendMessage({ browserControl: "toString" }),
    ).resolves.toBeUndefined();
    expect(other).toHaveBeenCalledTimes(2);
  });

  it("tells the popup from content scripts and pages framing it", () => {
    const popupUrl = fakeBrowser.runtime.getURL("/popup.html");
    const tab = (url: string) => ({ url }) as Browser.tabs.Tab;
    // The toolbar's popup, and popup.html in a tab of its own (the E2E and smoke tests)
    expect(() => requirePopupSender({ url: popupUrl })).not.toThrow();
    expect(() =>
      requirePopupSender({ url: popupUrl, tab: tab(popupUrl) }),
    ).not.toThrow();
    // A content script, and popup.html framed in a page
    for (const sender of [
      { url: "https://example.com/", tab: tab("https://example.com/") },
      { url: popupUrl, tab: tab("https://example.com/") },
      {},
    ]) {
      expect(() => requirePopupSender(sender)).toThrow(/popup/);
    }
  });
});
