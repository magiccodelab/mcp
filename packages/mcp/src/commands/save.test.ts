import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";

import type { StepContext } from "@/commands/commands";
import {
  dispositionFileName,
  download,
  isUrlArgument,
  safeFileName,
} from "@/commands/save";

describe("download's file names and arguments", () => {
  it("tells URLs from targets", () => {
    for (const url of [
      "https://example.com/a.pdf",
      "http://localhost/x",
      "blob:https://example.com/1",
      "data:text/plain,hi",
      "/files/a.pdf",
      "//cdn.example.com/a.pdf",
      "./a.pdf",
      "../a.pdf",
      "?page=2",
    ]) {
      expect(isUrlArgument(url), url).toBe(true);
    }
    for (const target of [
      "e12",
      "f1e3",
      "a:nth-child(2)",
      "li:first-child a",
      "getByRole('link', { name: 'PDF' })",
      "#download",
    ]) {
      expect(isUrlArgument(target), target).toBe(false);
    }
  });

  it("makes names safe to save", () => {
    expect(safeFileName("../../.bashrc", "x")).toBe("bashrc");
    expect(safeFileName("a\\b/c:d?.pdf", "x")).toBe("c_d_.pdf");
    expect(safeFileName("report. ", "x")).toBe("report");
    expect(safeFileName("CON", "x")).toBe("_CON");
    expect(safeFileName("nul.txt", "x")).toBe("_nul.txt");
    expect(safeFileName("console.log", "x")).toBe("console.log");
    expect(safeFileName("...", "download")).toBe("download");
  });

  it("reads Content-Disposition, filename* first", () => {
    expect(
      dispositionFileName(
        `attachment; filename="plain.csv"; filename*=UTF-8''%E2%82%AC%20rates.csv`,
      ),
    ).toBe("€ rates.csv");
    expect(dispositionFileName("attachment; filename=plain.csv")).toBe(
      "plain.csv",
    );
    expect(dispositionFileName("inline")).toBeNull();
    expect(dispositionFileName(null)).toBeNull();
  });

  it("honors --timeout and prints actionable suggestions on download failure", async () => {
    const hangingPage = {
      evaluate: vi.fn(
        () =>
          new Promise(() => {
            // simulate a stalled in-page fetch
          }),
      ),
    } as unknown as Page;
    const makeCtx = (page: Page, flags: Record<string, string | true> = {}) =>
      ({
        args: {
          positional: [{ text: "https://example.com/file.bin", quoted: false }],
          flags,
        },
        page: async () => page,
        io: { writeFile: vi.fn() },
        note: vi.fn(),
      }) as unknown as StepContext;

    await expect(
      download(makeCtx(hangingPage, { timeout: "50" })),
    ).rejects.toThrow(
      /Timed out after 50 ms.*requests.*Page\.setDownloadBehavior/s,
    );

    const statusPage = {
      evaluate: vi.fn(async () => ({
        ok: false,
        reason: "status",
        status: 403,
        text: "Forbidden",
        url: "https://example.com/secret.pdf",
      })),
    } as unknown as Page;
    await expect(download(makeCtx(statusPage))).rejects.toThrow(
      /403 Forbidden.*requests.*Page\.setDownloadBehavior/s,
    );

    const fetchErrPage = {
      evaluate: vi.fn(async () => ({
        ok: false,
        reason: "fetch",
        message: "Failed to fetch",
        url: "https://other.example/file.zip",
      })),
    } as unknown as Page;
    await expect(download(makeCtx(fetchErrPage))).rejects.toThrow(
      /CORS apply.*requests.*Page\.setDownloadBehavior/s,
    );
  });

  it("absorbs late evaluate rejections after timeout without unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectEval!: (err: Error) => void;
      const lateRejectPage = {
        evaluate: vi.fn(
          () =>
            new Promise((_, reject) => {
              rejectEval = reject;
            }),
        ),
      } as unknown as Page;
      const ctx = {
        args: {
          positional: [{ text: "https://example.com/slow.bin", quoted: false }],
          flags: { timeout: "20" },
        },
        page: async () => lateRejectPage,
        io: { writeFile: vi.fn() },
        note: vi.fn(),
      } as unknown as StepContext;

      await expect(download(ctx)).rejects.toThrow(/Timed out after 20 ms/);
      rejectEval(new Error("Target closed"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
