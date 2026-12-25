/**
 * Raw Chrome DevTools Protocol command (`--caps cdp`).
 */
import { sendCdp, subscribe } from "@/commands/cdp";
import { positional, timeoutFlag } from "@/commands/handlers/shared";
import {
  capTailWithMeta,
  capWithMeta,
  compactJson,
  outputCap,
  StepError,
} from "@/commands/output";
import type { Token } from "@/commands/parser";
import type { CommandDef } from "@/commands/types";

export const cdpCommands: CommandDef[] = [
  {
    name: "cdp",
    outputFile: (args) => args.positional[0]?.text !== "on",
    saveExt: (args) => (args.positional[0]?.text === "events" ? "txt" : "json"),
    usage:
      "cdp <Domain.method> [<json>] [--max N|all] [--timeout ms] [--path <file>|--save] | cdp on <Domain.event>... | cdp events [<Domain.event>] [--peek] [--max N|all] [--path <file>|--save] | cdp wait <Domain.event> [--timeout ms] [--max N|all] [--path <file>|--save]",
    help: "Raw Chrome DevTools Protocol on a session of your own on the tab (only with --caps cdp). `cdp on` buffers events (500), `cdp events` prints and clears them (use `--peek` to keep them in buffer), `cdp wait` waits for the next one. `--path`/`--save` exports large responses completely. When the tab is released, domains you enabled are disabled and overrides, interception and a paused debugger are cleared.",
    capability: "cdp",
    flags: { max: true, timeout: true, path: true, save: false, peek: false },
    maxArgs: Infinity,
    async run(ctx) {
      const state = await ctx.agentCdp();
      const first = positional(ctx.args, 0, "<Domain.method>");
      const events = (tokens: Token[]) => {
        const names = tokens.map((token) => token.text);
        for (const name of names) {
          if (!/^[A-Z]\w*\.\w+$/.test(name)) {
            throw new StepError(
              `${name} isn't a CDP event like Network.requestWillBeSent`,
            );
          }
        }
        return names;
      };
      const max = outputCap(
        ctx.args.flags.max,
        ctx.savingToFile ? true : undefined,
        ctx.full,
      );
      const format = (event: { method: string; params: unknown }) =>
        `${event.method} ${compactJson(event.params)}`;
      if (first === "on") {
        if (ctx.args.flags.peek) {
          throw new StepError("--peek only goes with `cdp events`");
        }
        if (ctx.args.flags.save) {
          throw new StepError("`cdp on` doesn't produce output to save");
        }
        const names = events(ctx.args.positional.slice(1));
        if (!names.length) throw new StepError("Missing <Domain.event>");
        for (const name of names) subscribe(state, name);
        return;
      }
      if (ctx.args.positional.length > 2) {
        throw new StepError(
          `cdp ${first} takes at most 1 extra argument, got ${ctx.args.positional.length - 1}. Quote JSON params as a single argument, e.g. cdp ${first} '{"key":"value"}'`,
        );
      }
      if (first === "events") {
        const [name] = events(ctx.args.positional.slice(1));
        const peek = Boolean(ctx.args.flags.peek);
        const picked = state.events.filter(
          (event) => !name || event.method === name,
        );
        ctx.setMeta?.({ itemCount: picked.length });
        if (!picked.length) {
          ctx.print(ctx.savingToFile ? "" : "(no events)");
          return;
        }
        const joined = picked.map(format).join("\n");
        const capped = capTailWithMeta(
          joined,
          max,
          "use --peek, raise --max all (up to 75,000), or use --path <file> / --save to export completely",
        );
        if (capped.truncated) {
          ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
          if (!peek && !ctx.savingToFile) {
            ctx.note(
              "output truncated; events kept in buffer — re-run with --max all, --path <file>, or --save",
            );
          }
        } else if (!peek) {
          const clearMatched = () => {
            state.events = state.events.filter(
              (event) => !picked.includes(event),
            );
          };
          if (ctx.onAfterOutput) ctx.onAfterOutput(clearMatched);
          else clearMatched();
        }
        ctx.print(capped.text);
        return;
      }
      if (ctx.args.flags.peek) {
        throw new StepError("--peek only goes with `cdp events`");
      }
      if (first === "wait") {
        const [name] = events(ctx.args.positional.slice(1));
        if (!name) throw new StepError("Missing <Domain.event>");
        subscribe(state, name);
        const timeout = timeoutFlag(ctx.args);
        const event = await new Promise<{
          method: string;
          params: unknown;
        } | null>((resolve) => {
          const cleanup = () => {
            clearTimeout(timer);
            ctx.signal?.removeEventListener("abort", onAbort);
            state.session.off(name as "Debugger.paused", listener as never);
          };
          const listener = (params: unknown) => {
            cleanup();
            resolve({ method: name, params });
          };
          const onAbort = () => {
            cleanup();
            resolve(null);
          };
          const timer = setTimeout(() => {
            cleanup();
            resolve(null);
          }, timeout);
          timer.unref?.();
          ctx.signal?.addEventListener("abort", onAbort, { once: true });
          state.session.once(name as "Debugger.paused", listener as never);
        });
        if (!event) throw new StepError(`No ${name} within ${timeout} ms`);
        const capped = capWithMeta(
          format(event),
          max,
          "use --max all (up to 75,000), --path <file>, or --save to export completely",
        );
        if (capped.truncated) {
          ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
        }
        ctx.print(capped.text);
        return;
      }
      if (!/^[A-Z]\w*\.\w+$/.test(first)) {
        throw new StepError(`${first} isn't a CDP method like Network.enable`);
      }
      let params: Record<string, unknown> | undefined;
      const json = ctx.args.positional[1]?.text;
      if (json) {
        try {
          params = JSON.parse(json) as Record<string, unknown>;
        } catch {
          throw new StepError(
            `The params aren't valid JSON: ${json.slice(0, 80)}`,
          );
        }
      }
      const result = await sendCdp(state, first, params);
      const capped = capWithMeta(
        compactJson(result),
        max,
        "use --max all (up to 75,000), --path <file>, or --save to export completely",
      );
      if (capped.truncated) {
        ctx.setMeta?.({ truncated: true, totalChars: capped.totalChars });
      }
      ctx.print(capped.text);
    },
  },
];
