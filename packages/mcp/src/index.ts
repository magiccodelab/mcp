#!/usr/bin/env node
import { program } from "commander";

import type { Capability, SessionMode } from "@/contracts";
import { runThin } from "@/thin/server";
import { VERSION } from "@/version";

const CAPABILITIES: Capability[] = ["cdp"];
const SESSION_MODES: readonly SessionMode[] = ["auto", "native", "debugger"];

program
  .name("mcp-server-browsermcp")
  .version(VERSION)
  .option(
    "--caps <list>",
    `optional capabilities, comma-separated: ${CAPABILITIES.join(", ")}`,
  )
  .option(
    "--port <port>",
    "use the daemon on this port only (set the same port in the extension; env: BROWSERMCP_PORT)",
  )
  .option(
    "--instance <id>",
    "target browser instance ID (e.g. instance-xxxxxx) or profile label (env: BROWSERMCP_INSTANCE)",
  )
  .option(
    "--session <id>",
    "task session ID; auto-assigns task-N when omitted (env: BROWSERMCP_SESSION)",
  )
  .option(
    "--mode <mode>",
    "execution mode: auto, native, or debugger (env: BROWSERMCP_MODE)",
  )
  .action(
    async (options: {
      caps?: string;
      port?: string;
      instance?: string;
      session?: string;
      mode?: string;
    }) => {
      const requested = (options.caps ?? "")
        .split(",")
        .map((cap) => cap.trim())
        .filter(Boolean);
      const unknown = requested.filter(
        (cap) => !CAPABILITIES.includes(cap as Capability),
      );
      if (unknown.length > 0) {
        console.error(
          `Unknown capabilities: ${unknown.join(", ")}. Available: ${CAPABILITIES.join(", ")}`,
        );
        process.exit(1);
      }
      const portRaw =
        options.port?.trim() || process.env.BROWSERMCP_PORT?.trim();
      const port = portRaw ? Number.parseInt(portRaw, 10) : undefined;
      if (
        port !== undefined &&
        (!/^\d+$/.test(portRaw ?? "") || !(port > 0 && port < 65536))
      ) {
        console.error(`Invalid port: ${portRaw}`);
        process.exit(1);
      }
      const modeRaw = (
        options.mode?.trim() ||
        process.env.BROWSERMCP_MODE?.trim() ||
        ""
      ).toLowerCase();
      let mode: SessionMode | undefined;
      if (modeRaw) {
        if (!SESSION_MODES.includes(modeRaw as SessionMode)) {
          console.error(
            `Invalid mode: ${modeRaw}. Available: ${SESSION_MODES.join(", ")}`,
          );
          process.exit(1);
        }
        mode = modeRaw as SessionMode;
      }
      const sessionId =
        options.session?.trim() ||
        process.env.BROWSERMCP_SESSION?.trim() ||
        undefined;
      const instanceId =
        options.instance?.trim() ||
        process.env.BROWSERMCP_INSTANCE?.trim() ||
        undefined;
      await runThin({
        capabilities: requested as Capability[],
        port,
        session:
          sessionId || instanceId || mode
            ? { id: sessionId, instanceId, mode }
            : undefined,
      });
    },
  );

program.parse(process.argv);
