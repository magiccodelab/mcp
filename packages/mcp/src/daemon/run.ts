import { Command } from "commander";

import type { CreateCommandEngine } from "@/contracts";
import { DaemonAlreadyRunningError, startDaemon } from "@/daemon/daemon";
import { createFileLogger } from "@/daemon/log";
import { browserMcpHome, daemonLogPath, ensureHome } from "@/daemon/paths";
import type { Logger } from "@/utils/log";

const UNHANDLED_REJECTION_WARN_THRESHOLD = 5;
const DEFAULT_MAX_UNCAUGHT_EXCEPTIONS = 3;

export type ProcessGuardOptions = {
  /** Trigger `onFatalUncaughtException` after this many `uncaughtException` events (default: 3) */
  maxUncaughtExceptions?: number;
  /** Optional callback invoked to gracefully drain and exit when repeated uncaught exceptions risk corrupted daemon state */
  onFatalUncaughtException?: (error: Error, count: number) => void;
};

export type ProcessGuardHandle = {
  getUnhandledRejectionCount(): number;
  getUncaughtExceptionCount(): number;
  dispose(): void;
};

/**
 * Installs process-level exception & unhandledRejection guards so transient async errors
 * are counted and logged with warnings instead of crashing immediately, while repeated
 * uncaught exceptions trigger a clean drain so the daemon never lingers with corrupted locks.
 */
export function installDaemonProcessGuards(
  log: Logger,
  options: ProcessGuardOptions = {},
): ProcessGuardHandle {
  let unhandledRejections = 0;
  let uncaughtExceptions = 0;
  let fatalTriggered = false;
  const maxUncaught =
    options.maxUncaughtExceptions ?? DEFAULT_MAX_UNCAUGHT_EXCEPTIONS;

  const onUncaughtException = (error: Error) => {
    uncaughtExceptions++;
    log(`Uncaught exception (#${uncaughtExceptions}):`, error);
    if (
      !fatalTriggered &&
      maxUncaught > 0 &&
      uncaughtExceptions >= maxUncaught &&
      options.onFatalUncaughtException
    ) {
      fatalTriggered = true;
      log(
        `[WARN] Reached ${uncaughtExceptions} uncaught exceptions; initiating graceful daemon shutdown`,
      );
      options.onFatalUncaughtException(error, uncaughtExceptions);
    }
  };
  const onUnhandledRejection = (reason: unknown) => {
    unhandledRejections++;
    if (unhandledRejections >= UNHANDLED_REJECTION_WARN_THRESHOLD) {
      log(
        `[WARN] Repeated unhandledRejection (#${unhandledRejections}); daemon staying alive:`,
        reason,
      );
    } else {
      log(`Unhandled rejection (#${unhandledRejections}):`, reason);
    }
  };

  process.on("uncaughtException", onUncaughtException);
  process.on("unhandledRejection", onUnhandledRejection);

  return {
    getUnhandledRejectionCount: () => unhandledRejections,
    getUncaughtExceptionCount: () => uncaughtExceptions,
    dispose: () => {
      process.off("uncaughtException", onUncaughtException);
      process.off("unhandledRejection", onUnhandledRejection);
    },
  };
}

/**
 * The daemon process's entry: `node dist/daemon.js [--port <port>] [--no-idle-exit]`, started detached by a thin process or `browsermcp daemon start`. Logs to `~/.browsermcp/daemon.log` (and stderr with `--stderr`, for running it by hand)
 */
export async function runDaemon(options: {
  argv: string[];
  version: string;
  createEngine: CreateCommandEngine;
  idleExitMs?: number;
}) {
  const command = new Command()
    .name("browsermcp-daemon")
    .option(
      "--port <port>",
      "listen on this port only (env: BROWSERMCP_PORT)",
      (value) => Number.parseInt(value, 10),
    )
    .option(
      "--no-idle-exit",
      "keep the daemon running without idle auto-exit (env: BROWSERMCP_NO_IDLE_EXIT)",
    )
    .option("--stderr", "also log to stderr")
    .parse(options.argv);
  const opts = command.opts<{
    port?: number;
    idleExit?: boolean;
    stderr?: boolean;
  }>();

  const envPortRaw = process.env.BROWSERMCP_PORT?.trim();
  const envPort =
    envPortRaw && /^\d+$/.test(envPortRaw)
      ? Number.parseInt(envPortRaw, 10)
      : undefined;
  const port =
    opts.port !== undefined && Number.isInteger(opts.port)
      ? opts.port
      : envPort;
  const envNoIdle = ["1", "true", "yes"].includes(
    (process.env.BROWSERMCP_NO_IDLE_EXIT ?? "").trim().toLowerCase(),
  );
  // Commander parses `--no-idle-exit` as `idleExit: false` (default `true`)
  const noIdleExit = opts.idleExit === false || envNoIdle;
  const stderr = opts.stderr;

  const home = browserMcpHome();
  ensureHome(home);
  const log = createFileLogger(daemonLogPath(home, port), { echo: stderr });
  let activeDaemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
  const forceExitAfterStopTimeout = (reason: string, exitCode: number) => {
    const fallback = setTimeout(() => {
      log(`Force exiting after stop timeout (${reason})`);
      process.exit(exitCode);
    }, 5_000);
    fallback.unref?.();
  };
  const guards = installDaemonProcessGuards(log, {
    onFatalUncaughtException: () => {
      if (activeDaemon) {
        forceExitAfterStopTimeout("repeated uncaughtException", 1);
        void activeDaemon.stop("repeated uncaughtException");
      } else {
        process.exit(1);
      }
    },
  });

  try {
    const daemon = await startDaemon({
      home,
      port,
      version: options.version,
      createEngine: options.createEngine,
      idleExitMs: options.idleExitMs,
      noIdleExit,
      log,
      getUnhandledRejectionCount: guards.getUnhandledRejectionCount,
    });
    activeDaemon = daemon;
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        forceExitAfterStopTimeout(signal, 0);
        void daemon.stop(signal);
      });
    }
    await daemon.stopped;
    guards.dispose();
    process.exit(0);
  } catch (error) {
    guards.dispose();
    if (error instanceof DaemonAlreadyRunningError) {
      log(error.message, "- exiting");
      process.exit(0);
    }
    log("The daemon couldn't start:", error);
    process.exit(1);
  }
}
