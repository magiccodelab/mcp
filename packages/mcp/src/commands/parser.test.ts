import { describe, expect, it } from "vitest";

import {
  parseArgs,
  parseCommands,
  ParseError,
  tokenize,
} from "@/commands/parser";

const texts = (line: string) => tokenize(line).map((token) => token.text);

describe("parseCommands", () => {
  it("skips blank lines and comments, and numbers the steps", () => {
    const lines = parseCommands(
      "# setup\n\ngoto example.com\n  # again\nsnapshot -i\n",
    );
    expect(lines.map((line) => [line.step, line.source])).toEqual([
      [1, "goto example.com"],
      [2, "snapshot -i"],
    ]);
  });

  it("doesn't tokenize, so a bad line is reported against its own line", () => {
    expect(parseCommands('get title\nfill e1 "hunt\\er2"')).toHaveLength(2);
  });

  it("accepts an array of lines, each possibly with several", () => {
    expect(
      parseCommands(["goto a", "click e1\npress Enter"]).map((l) => l.source),
    ).toEqual(["goto a", "click e1", "press Enter"]);
  });

  it("joins multiline quoted eval blocks into a single command", () => {
    const lines = parseCommands(`goto example.com
eval "() => {
  const greeting = \\"hello\\";
  return greeting + ' world';
}"
get title`);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual({ step: 1, source: "goto example.com" });
    expect(lines[1].step).toBe(2);
    expect(lines[1].source).toContain("return greeting + ' world';");
    expect(lines[2]).toEqual({ step: 3, source: "get title" });
  });

  it("joins multiline JSON arguments for cdp commands", () => {
    const lines = parseCommands(`goto example.com
cdp Network.emulateNetworkConditions {
  "offline": true,
  "label": "contains } brace",
  "nested": [1, 2]
}
get title`);
    expect(lines).toHaveLength(3);
    expect(lines[1].step).toBe(2);
    const tokens = tokenize(lines[1].source);
    expect(tokens[0].text).toBe("cdp");
    expect(tokens[1].text).toBe("Network.emulateNetworkConditions");
    expect(JSON.parse(tokens[2].text)).toEqual({
      offline: true,
      label: "contains } brace",
      nested: [1, 2],
    });
    expect(lines[2]).toEqual({ step: 3, source: "get title" });
  });

  it("leaves an unclosed cdp JSON block on its own line for error reporting", () => {
    const lines = parseCommands(
      `cdp Page.navigate {\n  "url": "https://a.com"`,
    );
    expect(lines).toHaveLength(2);
    expect(() => tokenize(lines[0].source)).toThrow(ParseError);
  });
});

describe("tokenize", () => {
  it("decodes double-quoted arguments as JSON strings", () => {
    expect(tokenize('fill e3 "He said \\"hi\\"\\n" --submit')).toEqual([
      { text: "fill", quoted: false },
      { text: "e3", quoted: false },
      { text: 'He said "hi"\n', quoted: true },
      { text: "--submit", quoted: false },
    ]);
  });

  it("keeps locators, attribute selectors and JSON whole", () => {
    expect(
      texts(`click getByRole('button', { name: 'Submit order' }).first()`),
    ).toEqual([
      "click",
      "getByRole('button', { name: 'Submit order' }).first()",
    ]);
    expect(texts(`click a[title="x y"]`)).toEqual(["click", 'a[title="x y"]']);
    expect(
      texts(
        `cdp Network.emulateNetworkConditions {"offline": true, "latency": 0}`,
      ),
    ).toEqual([
      "cdp",
      "Network.emulateNetworkConditions",
      '{"offline": true, "latency": 0}',
    ]);
    expect(texts(`click getByText(/sign (in|up)/i)`)).toEqual([
      "click",
      "getByText(/sign (in|up)/i)",
    ]);
    expect(texts(`click getByText('a ) b')`)).toEqual([
      "click",
      "getByText('a ) b')",
    ]);
  });

  it("fails on unbalanced brackets and quotes", () => {
    expect(() => tokenize(`click getByRole('button'`)).toThrow(ParseError);
    expect(() => tokenize(`fill e1 "abc`)).toThrow(/Missing closing/);
  });

  it("gives a column, never the text, in errors", () => {
    expect(() => tokenize(`fill e1 "hunt\\er2"`)).toThrow(
      "Bad escaping in the quoted argument at column 9",
    );
    expect(() => tokenize(`fill e1 "hunter2`)).toThrow(
      'Missing closing " for the quote at column 9',
    );
    for (const line of [`fill e1 "hunt\\er2"`, `fill e1 "hunter2`]) {
      expect(() => tokenize(line)).not.toThrow(/hunt/);
    }
  });

  it("passes eval's code to JavaScript with its backslashes, decoding only the quote's escape", () => {
    expect(texts(`eval "() => [1].join('\\n') + /\\d/.source"`)).toEqual([
      "eval",
      "() => [1].join('\\n') + /\\d/.source",
    ]);
    expect(texts(`eval "() => \\"a\\\\nb\\u00a0\\""`)).toEqual([
      "eval",
      '() => "a\\\\nb\\u00a0"',
    ]);
    expect(texts(`eval '() => "x\\'y"' e1`)).toEqual([
      "eval",
      `() => "x'y"`,
      "e1",
    ]);
  });

  it("takes single-quoted arguments", () => {
    expect(tokenize(`fill getByLabel('Phone') 'hello world'`)).toEqual([
      { text: "fill", quoted: false },
      { text: "getByLabel('Phone')", quoted: false },
      { text: "hello world", quoted: true },
    ]);
    expect(texts(`type 'it\\'s "fine"\\n'`)).toEqual(["type", `it's "fine"\n`]);
  });
});

describe("parseArgs", () => {
  it("splits flags from positional arguments", () => {
    const args = parseArgs("snapshot", tokenize("e5 -i --depth 3"), {
      i: false,
      depth: true,
    });
    expect(args.positional.map((t) => t.text)).toEqual(["e5"]);
    expect(args.flags).toEqual({ i: true, depth: "3" });
  });

  it("treats quoted text that looks like a flag as an argument", () => {
    const args = parseArgs("fill", tokenize('e1 "--submit"'), {
      submit: false,
    });
    expect(args.positional.map((t) => t.text)).toEqual(["e1", "--submit"]);
    expect(args.flags).toEqual({});
  });

  it("names the command's help for unknown flags", () => {
    expect(() => parseArgs("click", tokenize("e1 --force"), {})).toThrow(
      "click has no --force flag. Run `help click`",
    );
  });

  it("accepts camelCase flags such as --httpOnly and --sameSite", () => {
    const args = parseArgs(
      "cookies",
      tokenize("set sid abc --httpOnly --sameSite Lax"),
      {
        httpOnly: false,
        sameSite: true,
      },
    );
    expect(args.positional.map((t) => t.text)).toEqual(["set", "sid", "abc"]);
    expect(args.flags).toEqual({ httpOnly: true, sameSite: "Lax" });
  });

  it("supports --flag=value syntax for value flags and rejects it for switches", () => {
    const args = parseArgs(
      "screenshot",
      tokenize("--format=png --timeout=30000 --full --path=out.png"),
      {
        format: true,
        timeout: true,
        full: false,
        path: true,
      },
    );
    expect(args.flags).toEqual({
      format: "png",
      timeout: "30000",
      full: true,
      path: "out.png",
    });
    expect(() =>
      parseArgs("screenshot", tokenize("--full=true"), { full: false }),
    ).toThrow(/doesn't take a value/);
    expect(() =>
      parseArgs("screenshot", tokenize("--bogus=1"), { full: false }),
    ).toThrow(/has no --bogus flag/);
  });
});
