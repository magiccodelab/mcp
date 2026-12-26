import type {
  ConsoleMessage,
  Locator,
  Page,
  Request,
  Response,
} from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import { resolveOne, withPointer } from "@/commands/actions";
import { interactionCommands } from "@/commands/handlers/interaction";
import { navigationCommands } from "@/commands/handlers/navigation";
import { createSessionTabCommands } from "@/commands/handlers/session-tabs";
import { TabState } from "@/commands/tab-state";
import type { StepContext } from "@/commands/types";

type LabelHandle = {
  asElement(): object | null;
  dispose(): Promise<void>;
};
type PointerBox = { x: number; y: number; width: number; height: number };

function pointerFixture() {
  const labelHandle = {
    asElement: vi.fn(() => null),
    dispose: vi.fn(async () => {}),
  };
  const handle = {
    evaluateHandle: vi.fn(async (): Promise<LabelHandle> => labelHandle),
    evaluate: vi.fn(
      async (): Promise<{ ok: boolean; reason?: string; by?: string }> => ({
        ok: true,
      }),
    ),
    boundingBox: vi.fn(async (): Promise<PointerBox | null> => ({
      x: 10,
      y: 20,
      width: 20,
      height: 10,
    })),
    click: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };
  const locator = { elementHandle: async () => handle } as unknown as Locator;
  return { locator, handle, labelHandle };
}

it("releases the ordinary element and its temporary handle after using the pointer", async () => {
  const { locator, handle, labelHandle } = pointerFixture();

  const result = await withPointer(locator, "#target", async (point) => {
    expect(point).toEqual({ handle, x: 20, y: 25 });
    expect(handle.dispose).not.toHaveBeenCalled();
    return "clicked";
  });

  expect(result).toBe("clicked");
  expect(labelHandle.dispose).toHaveBeenCalledOnce();
  expect(handle.dispose).toHaveBeenCalledOnce();
});

it("releases the first label before retrying and cleans up even if the action fails", async () => {
  const { locator, handle } = pointerFixture();
  const first = {
    evaluate: vi.fn(async () => ({ ok: false, reason: "hidden" })),
    dispose: vi.fn(async () => {}),
  };
  const second = {
    evaluate: vi.fn(async () => ({ ok: true })),
    boundingBox: handle.boundingBox,
    dispose: vi.fn(async () => {}),
  };
  handle.evaluateHandle
    .mockResolvedValueOnce({ asElement: () => first, dispose: first.dispose })
    .mockResolvedValueOnce({
      asElement: () => second,
      dispose: second.dispose,
    });

  await expect(
    withPointer(locator, "#control", async ({ handle: target }) => {
      expect(target).toBe(second);
      expect(first.dispose).toHaveBeenCalledOnce();
      expect(second.dispose).not.toHaveBeenCalled();
      throw new Error("action failed");
    }),
  ).rejects.toThrow("action failed");

  expect(second.dispose).toHaveBeenCalledOnce();
  expect(handle.dispose).toHaveBeenCalledOnce();
});

it("stops retrying when a previously actionable element no longer has a box", async () => {
  const { locator, handle, labelHandle } = pointerFixture();
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValueOnce(0)
    .mockReturnValue(3000);
  handle.boundingBox.mockResolvedValueOnce(null);
  const action = vi.fn();
  try {
    await expect(withPointer(locator, "#gone", action)).rejects.toThrow(
      "#gone isn't visible",
    );
    expect(action).not.toHaveBeenCalled();
    expect(labelHandle.dispose).toHaveBeenCalledOnce();
    expect(handle.dispose).toHaveBeenCalledOnce();
  } finally {
    clock.mockRestore();
  }
});

describe("resolveOne and force click", () => {
  it("lists up to 3 element previews when multiple elements match", async () => {
    const fakeLocator = {
      count: vi.fn(async () => 4),
      evaluateAll: vi.fn(async () => [
        '1. <button#first.btn.primary> "Buy now"',
        '2. <button#second.btn> "Add to cart"',
        '3. <button.btn> "Save"',
      ]),
    };
    const fakePage = {
      locator: vi.fn(() => fakeLocator),
    } as unknown as Page;

    await expect(
      resolveOne(
        fakePage,
        { kind: "css", selector: "button", source: "button" },
        100,
      ),
    ).rejects.toThrow(
      `button matched 4 elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)
Matches:
  1. <button#first.btn.primary> "Buy now"
  2. <button#second.btn> "Add to cart"
  3. <button.btn> "Save"
  … and 1 more`,
    );
  });

  it("includes actionable hints when an element is covered", async () => {
    const { locator, handle, labelHandle } = pointerFixture();
    handle.evaluate.mockResolvedValue({
      ok: false,
      reason: "covered",
      by: "<div#modal>",
    });
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(0)
      .mockReturnValue(3000);
    try {
      await expect(withPointer(locator, "#submit", vi.fn())).rejects.toThrow(
        "#submit is covered by `<div#modal>`. Close or dismiss it first (try `press Escape`, scroll it into view, or retry with `click --force`)",
      );
      expect(labelHandle.dispose).toHaveBeenCalled();
      expect(handle.dispose).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("skips actionability checks when force is true", async () => {
    const { locator, handle, labelHandle } = pointerFixture();
    handle.evaluate.mockImplementation(async () => undefined as never);
    const action = vi.fn(async () => "forced");

    const res = await withPointer(locator, "#covered", action, { force: true });
    expect(res).toBe("forced");
    expect(action).toHaveBeenCalledOnce();
    expect(labelHandle.dispose).toHaveBeenCalledOnce();
    expect(handle.dispose).toHaveBeenCalledOnce();
  });

  it("registers --force on the click command and invokes it without failing on covered elements", async () => {
    const clickCmd = interactionCommands.find((c) => c.name === "click")!;
    expect(clickCmd.flags?.force).toBe(false);
    const { locator, handle } = pointerFixture();
    handle.evaluate.mockResolvedValue({
      ok: false,
      reason: "covered",
      by: "<div#overlay>",
    });
    const fakePage = {
      locator: vi.fn(() => ({
        count: vi.fn(async () => 1),
        elementHandle: locator.elementHandle,
      })),
      mainFrame: () => ({}),
      on: vi.fn(),
      off: vi.fn(),
      evaluate: vi.fn(async () => "visible"),
    } as unknown as Page;
    const ctx = {
      args: {
        positional: [{ text: "#target", quoted: false }],
        flags: { force: true },
      },
      page: async () => fakePage,
      note: vi.fn(),
    } as unknown as StepContext;

    await clickCmd.run(ctx);
    expect(handle.click).toHaveBeenCalledWith(
      expect.objectContaining({ force: true }),
    );
  });
});

describe("navigation enhancements", () => {
  const gotoCmd = navigationCommands.find((c) => c.name === "goto")!;
  const waitCmd = navigationCommands.find((c) => c.name === "wait")!;

  function makeNativeCtx(
    args: StepContext["args"],
    overrides: Partial<StepContext["native"]> = {},
    page?: Page,
  ): { ctx: StepContext; notes: string[] } {
    const notes: string[] = [];
    const ctx = {
      args,
      notes,
      note: (msg: string) => notes.push(msg),
      currentTabId: () => 1,
      pageForGoto: async () => page!,
      page: async () => page!,
      native: {
        available: true,
        captureAvailable: true,
        preferred: true,
        strict: false,
        requireTabId: () => 1,
        ensureTabForGoto: vi.fn(async (url: string) => ({
          tabId: 1,
          created: true,
          tab: { tabId: 1, url, title: "T", status: "complete" },
        })),
        navigate: vi.fn(async (_tabId: number, url: string) => ({
          tab: { tabId: 1, url, title: "T", status: "complete" },
          redirectChain: [],
        })),
        reload: vi.fn(),
        getTab: vi.fn(),
        executeScript: vi.fn(async () => ({ value: true })),
        wait: vi.fn(async () => ({ matched: true })),
        captureVisibleTab: vi.fn(),
        protectTab: vi.fn(),
        ...overrides,
      },
    } as unknown as StepContext;
    return { ctx, notes };
  }

  it("supports goto --wait-until and --timeout and rejects invalid values", async () => {
    const page = {
      goto: vi.fn(async () => null),
      url: () => "https://example.com/",
      waitForLoadState: vi.fn(async () => {}),
      evaluate: vi.fn(async () => "complete"),
    } as unknown as Page;

    const { ctx } = makeNativeCtx(
      {
        positional: [{ text: "https://example.com", quoted: false }],
        flags: { "wait-until": "domcontentloaded", timeout: "12345" },
      },
      {},
      page,
    );
    await gotoCmd.run(ctx);
    // domcontentloaded stays zero-CDP (`waitUntil: "loading"`) in native/auto mode
    expect(ctx.native.navigate).toHaveBeenCalledWith(
      1,
      "https://example.com",
      12345,
      "loading",
    );
    expect(page.goto).not.toHaveBeenCalled();

    const networkIdle = makeNativeCtx(
      {
        positional: [{ text: "https://example.com", quoted: false }],
        flags: { "wait-until": "networkidle", timeout: "12345" },
      },
      {},
      page,
    );
    await gotoCmd.run(networkIdle.ctx);
    expect(page.goto).toHaveBeenCalledWith("https://example.com", {
      waitUntil: "networkidle",
      timeout: 12345,
    });

    const bad = makeNativeCtx(
      {
        positional: [{ text: "https://example.com", quoted: false }],
        flags: { "wait-until": "bogus" },
      },
      {},
      page,
    );
    await expect(gotoCmd.run(bad.ctx)).rejects.toThrow(/--wait-until takes/);

    const strict = makeNativeCtx(
      {
        positional: [{ text: "https://example.com", quoted: false }],
        flags: { "wait-until": "networkidle" },
      },
      { strict: true },
      page,
    );
    await expect(gotoCmd.run(strict.ctx)).rejects.toThrow(/requires CDP/);
  });

  it("retries transient runtime errors in native wait --fn and fails fast on SyntaxError", async () => {
    let calls = 0;
    const executeScript = vi.fn(async () => {
      calls++;
      if (calls === 1)
        throw new Error("TypeError: Cannot read properties of null");
      return { value: true };
    });
    const { ctx } = makeNativeCtx(
      {
        positional: [],
        flags: { fn: "() => window.ready", timeout: "1000" },
      },
      { executeScript },
    );
    await waitCmd.run(ctx);
    expect(executeScript).toHaveBeenCalledTimes(2);

    const syntax = makeNativeCtx(
      {
        positional: [],
        flags: { fn: "() => (", timeout: "1000" },
      },
      {
        executeScript: vi.fn(async () => {
          throw new Error("SyntaxError: Unexpected token ')'\n  at eval");
        }),
      },
    );
    await expect(waitCmd.run(syntax.ctx)).rejects.toThrow(
      "SyntaxError: Unexpected token ')'",
    );
  });

  it("waits for a matching response with --response and explains --network timeouts", async () => {
    const page = {
      waitForResponse: vi.fn(
        async (pred: (r: { url(): string }) => boolean) => {
          expect(pred({ url: () => "https://example.com/api/items?p=1" })).toBe(
            true,
          );
          expect(pred({ url: () => "https://example.com/other" })).toBe(false);
          return {
            status: () => 200,
            url: () => "https://example.com/api/items?p=1",
          };
        },
      ),
      waitForLoadState: vi.fn(async () => {
        throw new Error("timeout");
      }),
    } as unknown as Page;

    const resp = makeNativeCtx(
      {
        positional: [],
        flags: { response: "**/api/items*", timeout: "2000" },
      },
      {},
      page,
    );
    await waitCmd.run(resp.ctx);
    expect(resp.notes).toEqual(["200 https://example.com/api/items?p=1"]);

    const net = makeNativeCtx(
      {
        positional: [],
        flags: { network: true, timeout: "250" },
      },
      {},
      page,
    );
    await expect(waitCmd.run(net.ctx)).rejects.toThrow(
      /wait <selector>.*wait --text.*wait --response.*wait --quiet/s,
    );
  });

  it("waits for an element to disappear with --gone-target and checks hidden/aria-hidden/opacity/ancestors", async () => {
    let calls = 0;
    let capturedCode = "";
    const executeScript = vi.fn(
      async (_tabId: number, opts: { code: string }) => {
        calls++;
        capturedCode = opts.code;
        return { value: calls >= 2 };
      },
    );
    const { ctx } = makeNativeCtx(
      {
        positional: [],
        flags: { "gone-target": "#spinner", timeout: "1000" },
      },
      { executeScript },
    );
    await waitCmd.run(ctx);
    expect(executeScript).toHaveBeenCalledTimes(2);
    expect(capturedCode).toContain('hasAttribute("hidden")');
    expect(capturedCode).toContain('getAttribute("aria-hidden") === "true"');
    expect(capturedCode).toContain("Number(st.opacity) === 0");
    expect(capturedCode).toContain("cur.parentElement");
    expect(capturedCode).toContain("ShadowRoot");
  });
});

describe("tab select note", () => {
  it("notes the selected tab's title and URL", async () => {
    const tabCmd = createSessionTabCommands(() => []).find(
      (c) => c.name === "tab",
    )!;
    const notes: string[] = [];
    const ctx = {
      args: {
        positional: [
          { text: "select", quoted: false },
          { text: "42", quoted: false },
        ],
        flags: {},
      },
      note: (msg: string) => notes.push(msg),
      tabs: {
        select: vi.fn(async () => {}),
        list: vi.fn(async () => '* 42 "Fallback" — https://fallback.test'),
      },
      native: {
        available: true,
        getTab: vi.fn(async () => ({
          tabId: 42,
          title: "OpenRouter",
          url: "https://openrouter.ai/models",
        })),
      },
    } as unknown as StepContext;

    await tabCmd.run(ctx);
    expect(ctx.tabs.select).toHaveBeenCalledWith(42);
    expect(notes).toEqual([
      'tab 42: "OpenRouter" — https://openrouter.ai/models',
    ]);
  });
});

describe("TabState enhancements", () => {
  it("records console timestamp, expands JSHandle@ args, and tracks request metadata", async () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const page = {
      on: (event: string, fn: (...args: unknown[]) => void) => {
        handlers.set(event, fn);
      },
      off: vi.fn(),
      isClosed: () => false,
      evaluate: vi.fn(() => new Promise<boolean>(() => {})),
    } as unknown as Page;
    const state = new TabState(7, page);

    const msg = {
      location: () => ({ url: "https://example.com/app.js", lineNumber: 4 }),
      type: () => "log",
      text: () => "payload: JSHandle@object",
      args: () => [
        { jsonValue: async () => "payload:" },
        { jsonValue: async () => ({ count: 3, ok: true }) },
      ],
    } as unknown as ConsoleMessage;
    handlers.get("console")!(msg);
    await new Promise((r) => setTimeout(r, 20));
    expect(state.console[0].timestamp).toBeTypeOf("number");
    expect(state.console[0].text).toBe('payload: {"count":3,"ok":true}');

    const req = {
      resourceType: () => "fetch",
      failure: () => null,
    } as unknown as Request;
    handlers.get("request")!(req);
    const res = {
      request: () => req,
    } as unknown as Response;
    handlers.get("response")!(res);
    expect(state.requests[0].resourceType).toBe("fetch");
    expect(state.requests[0].startedAt).toBeTypeOf("number");
    expect(state.requests[0].durationMs).toBeGreaterThanOrEqual(0);

    // Default dialog probe timeout should be 400ms (still open at 150ms, resolves open by ~400ms)
    handlers.get("dialog")!({});
    const start = Date.now();
    const stillOpen = await state.isDialogStillOpen();
    expect(stillOpen).toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(350);
    state.dispose();
  });
});
