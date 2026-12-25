import { describe, expect, it } from "vitest";

import {
  argvToArgTokens,
  checkSteps,
  parseCommandInput,
} from "@/commands/batch";
import { availableCommands, COMMANDS_BY_NAME } from "@/commands/commands";

describe("parseCommandInput", () => {
  it("parses lines including multiline eval", () => {
    const steps = parseCommandInput({
      kind: "lines",
      input: `
# comment
goto https://example.com
eval "() => {
  const label = \\"hi\\";
  return label + '!';
}"
get title
`,
    });
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatchObject({
      kind: "line",
      step: 1,
      source: "goto https://example.com",
    });
    expect(steps[1]).toMatchObject({ kind: "line", step: 2 });
    expect(steps[1].kind === "line" && steps[1].source).toContain(
      "return label + '!';",
    );
    expect(steps[2]).toMatchObject({
      kind: "line",
      step: 3,
      source: "get title",
    });
  });

  it("preserves pre-tokenized argv with JS quotes, backslashes, and newlines", () => {
    const js = `() => {\n  const x = 'a' + "b";\n  return /\\d+/.test(x);\n}`;
    const steps = parseCommandInput({
      kind: "argv",
      argv: ["eval", js, "e1"],
    });
    expect(steps).toHaveLength(1);
    const { checked, invalid } = checkSteps(
      steps,
      [],
      COMMANDS_BY_NAME,
      availableCommands,
    );
    expect(invalid).toEqual([]);
    expect(checked).toHaveLength(1);
    expect(checked[0].def.name).toBe("eval");
    expect(checked[0].args.positional.map((t) => t.text)).toEqual([js, "e1"]);
  });

  it("handles mixed batch steps and skips empty steps", () => {
    const steps = parseCommandInput({
      kind: "batch",
      steps: [
        { kind: "lines", input: "# setup\ngoto example.com" },
        { kind: "argv", argv: [] },
        { kind: "argv", argv: ["cookies", "set", "tok", "v", "--httpOnly"] },
        { kind: "lines", input: "storage local get tok" },
      ],
    });
    expect(steps.map((s) => s.step)).toEqual([1, 2, 3]);
    const { checked, invalid } = checkSteps(
      steps,
      [],
      COMMANDS_BY_NAME,
      availableCommands,
    );
    expect(invalid).toEqual([]);
    expect(checked[1].def.name).toBe("cookies");
    expect(checked[1].args.flags.httpOnly).toBe(true);
    expect(checked[1].echo).toBe("cookies set tok");
    expect(checked[2].def.name).toBe("storage");
  });

  it("treats tokens after -- in argv as quoted positionals", () => {
    const tokens = argvToArgTokens(["e1", "--", "--submit"]);
    expect(tokens).toEqual([
      { text: "e1", quoted: false },
      { text: "--submit", quoted: true },
    ]);
  });

  it("collects all invalid steps upfront", () => {
    const steps = parseCommandInput({
      kind: "batch",
      steps: [
        { kind: "argv", argv: ["goto", "https://example.com"] },
        { kind: "argv", argv: ["frobnicate"] },
        { kind: "lines", input: "snapshot --bogus" },
      ],
    });
    const { invalid } = checkSteps(
      steps,
      [],
      COMMANDS_BY_NAME,
      availableCommands,
    );
    expect(invalid).toHaveLength(2);
    expect(invalid[0].step).toBe(2);
    expect(invalid[1].step).toBe(3);
  });

  it("suggests aliases and edit-distance matches for unknown commands", () => {
    const steps = parseCommandInput({
      kind: "batch",
      steps: [
        { kind: "argv", argv: ["goto_url", "https://example.com"] },
        { kind: "argv", argv: ["js", "() => 1"] },
        { kind: "argv", argv: ["html"] },
        { kind: "argv", argv: ["clik", "e1"] },
        { kind: "argv", argv: ["frobnicate"] },
      ],
    });
    const { invalid } = checkSteps(
      steps,
      [],
      COMMANDS_BY_NAME,
      availableCommands,
    );
    expect(invalid[0].error).toContain("Did you mean `goto`?");
    expect(invalid[1].error).toContain("Did you mean `eval`?");
    expect(invalid[2].error).toContain("Did you mean `get`?");
    expect(invalid[3].error).toContain("Did you mean `click`?");
    expect(invalid[4].error).not.toContain("Did you mean");
  });

  it("keeps leading-dash eval expressions after -- or non-flag expressions positional while rejecting unknown flags", () => {
    const validSteps = parseCommandInput({
      kind: "batch",
      steps: [
        { kind: "argv", argv: ["eval", "-1 + 2"] },
        { kind: "argv", argv: ["eval", "--", "-x"] },
        { kind: "argv", argv: ["eval", "--", "--counter"] },
        { kind: "argv", argv: ["eval", "--world", "isolated", "--", "-x"] },
      ],
    });
    const ok = checkSteps(validSteps, [], COMMANDS_BY_NAME, availableCommands);
    expect(ok.invalid).toEqual([]);
    expect(ok.checked.map((s) => s.args.positional.map((t) => t.text))).toEqual(
      [["-1 + 2"], ["-x"], ["--counter"], ["-x"]],
    );
    expect(ok.checked[3].args.flags.world).toBe("isolated");

    const badSteps = parseCommandInput({
      kind: "batch",
      steps: [
        { kind: "argv", argv: ["eval", "--bogus"] },
        { kind: "argv", argv: ["eval", "--raw", "--bogus"] },
        { kind: "argv", argv: ["eval", "--bogus", "document.title"] },
        { kind: "argv", argv: ["eval", "--bogus", "() => 1"] },
        { kind: "argv", argv: ["eval", "() => 1", "--bogus"] },
      ],
    });
    const bad = checkSteps(badSteps, [], COMMANDS_BY_NAME, availableCommands);
    expect(bad.invalid).toHaveLength(5);
    for (const err of bad.invalid) {
      expect(err.error).toContain("eval has no --bogus flag");
    }
  });
});
