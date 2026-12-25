/**
 * Command registry assembling all modular command handlers and exposing
 * structured command metadata for `help` and `help --json`.
 */
import { cdpCommands } from "@/commands/handlers/cdp";
import { inspectionCommands } from "@/commands/handlers/inspection";
import { interactionCommands } from "@/commands/handlers/interaction";
import { navigationCommands } from "@/commands/handlers/navigation";
import {
  createSessionTabCommands,
  formatCommandMetadata,
} from "@/commands/handlers/session-tabs";
import { storageCommands } from "@/commands/handlers/storage";
import {
  type CommandDef,
  type CommandMetadata,
  type StepContext,
  TARGETS_HELP,
  TIMEOUT_MAX_MS,
} from "@/commands/types";

export {
  type CommandDef,
  type CommandMetadata,
  type StepContext,
  TARGETS_HELP,
  TIMEOUT_MAX_MS,
};

export const COMMANDS: CommandDef[] = [];

COMMANDS.push(
  ...navigationCommands,
  ...interactionCommands,
  ...inspectionCommands,
  ...storageCommands,
  ...cdpCommands,
  ...createSessionTabCommands(() => COMMANDS),
);

/** The commands a session can run: those without a capability, and those whose capability it has. */
export function availableCommands(
  capabilities: readonly string[],
): CommandDef[] {
  return COMMANDS.filter(
    (command) =>
      !command.capability || capabilities.includes(command.capability),
  );
}

/** Structured command metadata for `help --json` and CLI discovery. */
export function commandsMetadata(
  capabilities: readonly string[] = [],
): CommandMetadata[] {
  return availableCommands(capabilities)
    .filter((command) => command.listed !== false)
    .map(formatCommandMetadata);
}

export const COMMANDS_BY_NAME = new Map(
  COMMANDS.map((command) => [command.name, command]),
);
