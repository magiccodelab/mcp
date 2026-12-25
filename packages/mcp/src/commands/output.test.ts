import { describe, expect, it } from "vitest";

import {
  cap,
  capTail,
  compactJson,
  errorMessage,
  FILE_OUTPUT_CAP,
  outputCap,
  READ_CAP,
  READ_CAP_MAX,
  readCap,
} from "@/commands/output";

describe("readCap", () => {
  it("takes a number, all, or nothing", () => {
    expect(readCap(undefined)).toBe(READ_CAP);
    expect(readCap("2000")).toBe(2000);
    expect(readCap("all")).toBe(READ_CAP_MAX);
    expect(readCap(String(READ_CAP_MAX * 2))).toBe(READ_CAP_MAX);
    expect(() => readCap("lots")).toThrow("--max takes a number");
  });
});

describe("outputCap", () => {
  it("keeps the regular inline cap and uses FILE_OUTPUT_CAP for exports or --full", () => {
    expect(outputCap(undefined, undefined)).toBe(READ_CAP);
    expect(outputCap("all", undefined)).toBe(READ_CAP_MAX);
    expect(outputCap(undefined, "page.html")).toBe(FILE_OUTPUT_CAP);
    expect(outputCap(undefined, true)).toBe(FILE_OUTPUT_CAP);
    expect(outputCap(undefined, "")).toBe(READ_CAP);
    expect(outputCap(undefined, "   ")).toBe(READ_CAP);
    expect(outputCap(undefined, undefined, true)).toBe(FILE_OUTPUT_CAP);
  });
});

describe("cap", () => {
  const lines = (n: number) => "x".repeat(99).concat("\n").repeat(n);

  it("offers --max all when it would read everything", () => {
    expect(cap(lines(200), READ_CAP, "narrow it")).toMatch(
      /… cut at \d+ of 20000 characters: --max all reads all of it, or narrow it$/,
    );
  });

  it("says --max all reads only the first part of a bigger text", () => {
    expect(cap(lines(1000), READ_CAP, "narrow it")).toContain(
      `--max all reads the first ${READ_CAP_MAX}, or narrow it`,
    );
  });

  it("only says how to narrow it at the ceiling", () => {
    expect(cap(lines(1000), READ_CAP_MAX, "narrow it")).toMatch(
      /characters: narrow it$/,
    );
  });

  it("defaults to hints mentioning --path and --save", () => {
    expect(cap(lines(1000), READ_CAP_MAX)).toContain("--path <file>");
    expect(cap(lines(1000), READ_CAP_MAX)).toContain("--save");
    expect(capTail(lines(1000), READ_CAP)).toContain("--path <file>");
    expect(capTail(lines(1000), READ_CAP)).toContain("--save");
  });
});

describe("compactJson & errorMessage", () => {
  it("handles BigInt and circular references safely", () => {
    const obj: Record<string, unknown> = { big: 12345678901234567890n };
    obj.self = obj;
    expect(compactJson(obj)).toBe(
      '{"big":"12345678901234567890","self":"[Circular]"}',
    );
    expect(compactJson({ a: 1 }, { pretty: true })).toBe('{\n  "a": 1\n}');
  });

  it("adds actionable hints for chrome://, stale context, and Open API IO errors", () => {
    expect(errorMessage(new Error("Cannot access a chrome:// URL"))).toContain(
      "goto <https://...>",
    );
    expect(
      errorMessage(new Error("Execution context was destroyed")),
    ).toContain("wait --load");
    expect(errorMessage(new Error("UNSUPPORTED_IO"))).toContain("--max all");
  });
});
