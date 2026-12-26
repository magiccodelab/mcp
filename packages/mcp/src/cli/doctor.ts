import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BG_PROTECT_CAPABILITY,
  CANCEL_CAPABILITY,
  DEFAULT_INSTANCE_CAPABILITY,
  DIAGNOSTICS_CAPABILITY,
  NATIVE_CAPTURE_CAPABILITY,
  NATIVE_TAB_OPS_CAPABILITY,
  RELAY_PORTS,
  RELAY_PROTOCOL_VERSION,
  STRUCTURED_ERRORS_CAPABILITY,
  WINDOW_OPS_CAPABILITY,
} from "@browsermcp/protocol";

import { type DaemonStatusEntry, inspectDaemons } from "@/cli/daemon-admin";
import {
  type BrowserDiagnosticsEntry,
  CLIENT_PROTOCOL_VERSION,
  type DefaultInstanceRecord,
  type ResolvedDefaultBrowser,
} from "@/contracts";
import { API_TOKEN_ENV, readPersistedApiToken } from "@/daemon/api-token";
import { fetchStatus, isProcessAlive, readDaemonInfo } from "@/daemon/info";
import {
  apiTokenPath,
  DEFAULT_RELAY_PORT,
  defaultInstancePath,
  identityPath,
} from "@/daemon/paths";

const RELAY_HOST = "127.0.0.1";
const EXPECTED_EXTENSION_CAPABILITIES = [
  NATIVE_TAB_OPS_CAPABILITY,
  NATIVE_CAPTURE_CAPABILITY,
  DIAGNOSTICS_CAPABILITY,
  BG_PROTECT_CAPABILITY,
  DEFAULT_INSTANCE_CAPABILITY,
  WINDOW_OPS_CAPABILITY,
  CANCEL_CAPABILITY,
  STRUCTURED_ERRORS_CAPABILITY,
] as const;

export type DoctorPortCheck = {
  port: number;
  status: "our-daemon" | "other-daemon" | "other-program" | "free";
  pid: number | null;
  version: string | null;
  protocol: number | null;
  needsUpgrade: boolean;
};

export type DoctorStateFileEntry = {
  name: string;
  path: string;
  kind:
    | "daemon-info"
    | "daemon-starting"
    | "daemon-start-lock"
    | "identity"
    | "api-token"
    | "default-instance";
  pid?: number;
  port?: number;
  version?: string;
  alive?: boolean;
  stale?: boolean;
  legacyDefault?: boolean;
};

export type DoctorIssue = {
  severity: "error" | "warn";
  code: string;
  message: string;
  suggestedCommand?: string;
};

export type DoctorSuggestedAction = {
  code: string;
  description: string;
  command?: string;
  autoFixable: boolean;
};

export type DoctorFixResult = {
  code: string;
  action: string;
  ok: boolean;
  message: string;
  path?: string;
};

export type DoctorAttachedTab = {
  tabId: number;
  chromeTabId: number;
  browser: string;
  instanceId: string;
  url: string;
  title: string;
  claimed: boolean;
};

export type DoctorDaemonEntry = DaemonStatusEntry & {
  uptimeMs?: number;
  activeSessions?: number;
  draining?: boolean;
  unhandledRejections?: number;
  diagnosticsError?: string;
};

export type DoctorReport = {
  ok: boolean;
  healthy: boolean;
  cliVersion: string;
  protocolVersion: number;
  clientProtocolVersion: number;
  nodeVersion: string;
  home: string;
  ports: DoctorPortCheck[];
  stateFiles: DoctorStateFileEntry[];
  daemons: DoctorDaemonEntry[];
  defaultInstance?: DefaultInstanceRecord;
  resolvedDefault?: ResolvedDefaultBrowser | null;
  instances: Array<Record<string, unknown>>;
  attachedTabs: DoctorAttachedTab[];
  extensionDiagnostics: BrowserDiagnosticsEntry[];
  issues: DoctorIssue[];
  suggestedActions: DoctorSuggestedAction[];
  fixesApplied?: DoctorFixResult[];
};

export type RunDoctorOptions = {
  home: string;
  port?: number;
  instanceId?: string;
  maxEvents?: number;
  currentVersion: string;
  env?: NodeJS.ProcessEnv;
  fix?: boolean;
  restartDaemon?: () => Promise<{ ok: boolean; detail?: string }>;
};

type RemoteDiagnosticsPayload = {
  uptimeMs?: number;
  activeSessions?: number;
  draining?: boolean;
  unhandledRejections?: number;
  defaultInstance?: DefaultInstanceRecord;
  resolvedDefault?: ResolvedDefaultBrowser | null;
  instances?: Array<Record<string, unknown>>;
  attachedTabs?: DoctorAttachedTab[];
  extensionDiagnostics?: BrowserDiagnosticsEntry[];
};

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: RELAY_HOST });
    const done = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(250, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function inspectStateFiles(
  home: string,
  runningByPort: Map<number, DaemonStatusEntry>,
): DoctorStateFileEntry[] {
  const entries: DoctorStateFileEntry[] = [];
  if (!existsSync(home)) {
    return entries;
  }
  const names = readdirSync(home).sort();
  for (const name of names) {
    const file = path.join(home, name);
    if (name === "daemon.json" || /^daemon-\d+\.json$/.test(name)) {
      const info = readDaemonInfo(file);
      const alive = info ? isProcessAlive(info.pid) : false;
      const liveEntry = info ? runningByPort.get(info.port) : undefined;
      const stale =
        !info || !alive || !liveEntry?.running || liveEntry.pid !== info.pid;
      entries.push({
        name,
        path: file,
        kind: "daemon-info",
        ...(info
          ? { pid: info.pid, port: info.port, version: info.version }
          : {}),
        alive,
        stale,
        ...(name === `daemon-${DEFAULT_RELAY_PORT}.json`
          ? { legacyDefault: true }
          : {}),
      });
      continue;
    }
    if (/^daemon(?:-\d+)?\.(?:starting\.json|start\.lock)$/.test(name)) {
      const isStartLock = name.endsWith(".start.lock");
      let pid: number | undefined;
      let version: string | undefined;
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as {
          pid?: unknown;
          version?: unknown;
        };
        if (typeof parsed.pid === "number") pid = parsed.pid;
        if (typeof parsed.version === "string") version = parsed.version;
      } catch {
        // Malformed lock/starting file counts as stale
      }
      const alive = pid !== undefined ? isProcessAlive(pid) : false;
      entries.push({
        name,
        path: file,
        kind: isStartLock ? "daemon-start-lock" : "daemon-starting",
        ...(pid !== undefined ? { pid } : {}),
        ...(version ? { version } : {}),
        alive,
        stale: !alive,
      });
    }
  }
  if (existsSync(identityPath(home))) {
    entries.push({
      name: "identity.json",
      path: identityPath(home),
      kind: "identity",
    });
  }
  if (existsSync(apiTokenPath(home))) {
    entries.push({
      name: "api-token",
      path: apiTokenPath(home),
      kind: "api-token",
    });
  }
  if (existsSync(defaultInstancePath(home))) {
    entries.push({
      name: "default-instance.json",
      path: defaultInstancePath(home),
      kind: "default-instance",
    });
  }
  return entries;
}

async function fetchDaemonDiagnostics(
  port: number,
  token: string,
  maxEvents: number,
  browser?: string,
): Promise<
  { ok: true; payload: RemoteDiagnosticsPayload } | { ok: false; error: string }
> {
  const params = new URLSearchParams({
    noWait: "1",
    maxEvents: String(maxEvents),
  });
  if (browser) {
    params.set("browser", browser);
  }
  try {
    const response = await fetch(
      `http://${RELAY_HOST}:${port}/api/v1/diagnostics?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4_000),
      },
    );
    if (!response.ok) {
      return {
        ok: false,
        error: `HTTP ${response.status} from /api/v1/diagnostics`,
      };
    }
    const payload = (await response.json()) as RemoteDiagnosticsPayload;
    return { ok: true, payload };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function collectDoctorReport(
  options: RunDoctorOptions,
): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const maxEvents = options.maxEvents ?? 20;
  const inspected = await inspectDaemons({
    home: options.home,
    port: options.port,
    currentVersion: options.currentVersion,
  });

  const runningByPort = new Map<number, DaemonStatusEntry>();
  for (const entry of inspected) {
    runningByPort.set(entry.port, entry);
  }

  const stateFiles = inspectStateFiles(options.home, runningByPort);
  const candidatePorts =
    options.port !== undefined
      ? [options.port]
      : [...new Set([...RELAY_PORTS, ...inspected.map((d) => d.port)])].sort(
          (a, b) => a - b,
        );

  const ports: DoctorPortCheck[] = await Promise.all(
    candidatePorts.map(async (port): Promise<DoctorPortCheck> => {
      const entry = runningByPort.get(port);
      if (entry?.running) {
        return {
          port,
          status: entry.hasToken ? "our-daemon" : "other-daemon",
          pid: entry.pid,
          version: entry.version,
          protocol: entry.protocol,
          needsUpgrade: entry.needsUpgrade,
        };
      }
      const status = await fetchStatus(port, 400, { retries: 0 });
      if (status) {
        return {
          port,
          status: "other-daemon",
          pid: status.pid,
          version: status.version,
          protocol: status.protocol,
          needsUpgrade: false,
        };
      }
      const listening = await isPortListening(port);
      return {
        port,
        status: listening ? "other-program" : "free",
        pid: null,
        version: null,
        protocol: null,
        needsUpgrade: false,
      };
    }),
  );

  const fallbackApiToken =
    env[API_TOKEN_ENV]?.trim() || readPersistedApiToken(options.home);
  const daemons: DoctorDaemonEntry[] = [];
  const instances: Array<Record<string, unknown>> = [];
  const attachedTabs: DoctorAttachedTab[] = [];
  const extensionDiagnostics: BrowserDiagnosticsEntry[] = [];
  let defaultInstance: DefaultInstanceRecord | undefined;
  let resolvedDefault: ResolvedDefaultBrowser | null | undefined;

  for (const entry of inspected) {
    const out: DoctorDaemonEntry = { ...entry };
    if (entry.running) {
      if (defaultInstance === undefined && entry.defaultInstance) {
        defaultInstance = entry.defaultInstance;
      }
      if (
        resolvedDefault === undefined &&
        entry.resolvedDefault !== undefined
      ) {
        resolvedDefault = entry.resolvedDefault;
      }
      const token =
        (entry.infoFile ? readDaemonInfo(entry.infoFile)?.token : undefined) ??
        fallbackApiToken;
      if (token) {
        const diag = await fetchDaemonDiagnostics(
          entry.port,
          token,
          maxEvents,
          options.instanceId,
        );
        if (diag.ok) {
          out.uptimeMs = diag.payload.uptimeMs;
          out.activeSessions = diag.payload.activeSessions;
          out.draining = diag.payload.draining;
          out.unhandledRejections = diag.payload.unhandledRejections;
          if (diag.payload.defaultInstance !== undefined) {
            defaultInstance = diag.payload.defaultInstance;
            out.defaultInstance = diag.payload.defaultInstance;
          }
          if (diag.payload.resolvedDefault !== undefined) {
            resolvedDefault = diag.payload.resolvedDefault;
            out.resolvedDefault = diag.payload.resolvedDefault;
          }
          if (Array.isArray(diag.payload.instances)) {
            instances.push(...diag.payload.instances);
          }
          if (Array.isArray(diag.payload.attachedTabs)) {
            attachedTabs.push(...diag.payload.attachedTabs);
          }
          if (Array.isArray(diag.payload.extensionDiagnostics)) {
            extensionDiagnostics.push(...diag.payload.extensionDiagnostics);
          }
        } else {
          out.diagnosticsError = diag.error;
        }
      } else {
        out.diagnosticsError = `No bearer token available in ${options.home}`;
      }
    }
    daemons.push(out);
  }

  const issues: DoctorIssue[] = [];
  const suggestedActions: DoctorSuggestedAction[] = [];
  const addedActions = new Set<string>();
  const addAction = (action: DoctorSuggestedAction) => {
    const key = `${action.code}:${action.command ?? ""}`;
    if (addedActions.has(key)) return;
    addedActions.add(key);
    suggestedActions.push(action);
  };

  const runningDaemons = daemons.filter((d) => d.running);
  const portByNumber = new Map<number, DoctorPortCheck>(
    ports.map((p) => [p.port, p]),
  );
  const localDaemonJs = fileURLToPath(new URL("./daemon.js", import.meta.url));
  let localDaemonMtimeMs: number | undefined;
  try {
    localDaemonMtimeMs = statSync(localDaemonJs).mtimeMs;
  } catch {
    // Running from source (vitest) or custom layout without built daemon.js
  }

  let sandboxIsolated = false;
  for (const file of stateFiles) {
    if (
      file.kind === "daemon-info" &&
      file.alive === true &&
      file.port !== undefined
    ) {
      const portCheck = portByNumber.get(file.port);
      if (portCheck?.status === "free") {
        sandboxIsolated = true;
        issues.push({
          severity: "error",
          code: "SANDBOX_LOOPBACK_ISOLATED",
          message: `State file ${file.name} references live pid ${file.pid} on port ${file.port}, but 127.0.0.1:${file.port} is unreachable. You appear to be inside a network-isolated sandbox; do NOT start or restart the daemon here or it will overwrite the host daemon.json.`,
        });
        addAction({
          code: "SANDBOX_LOOPBACK_ISOLATED",
          description:
            "Run `browsermcp` outside the network-isolated sandbox, or switch to the `browsermcp` MCP tool.",
          autoFixable: false,
        });
      }
    }
  }

  if (runningDaemons.length === 0) {
    issues.push({
      severity: "error",
      code: "NO_RUNNING_DAEMON",
      message: sandboxIsolated
        ? "No Browser MCP daemon is reachable from this environment (possible network sandbox isolation)."
        : "No Browser MCP daemon is running. Run `browsermcp daemon start` or execute any browser command to start it.",
      ...(!sandboxIsolated
        ? { suggestedCommand: "browsermcp daemon start" }
        : {}),
    });
    if (!sandboxIsolated) {
      addAction({
        code: "NO_RUNNING_DAEMON",
        command: "browsermcp daemon start",
        description: "Start the shared Browser MCP local daemon.",
        autoFixable: false,
      });
    }
  }
  for (const d of runningDaemons) {
    if (d.needsUpgrade) {
      issues.push({
        severity: "warn",
        code: "DAEMON_NEEDS_UPGRADE",
        message: `Daemon on port ${d.port} is version ${d.version} (protocol ${d.protocol}); CLI is ${options.currentVersion} (protocol ${RELAY_PROTOCOL_VERSION}). Run \`browsermcp daemon restart\`.`,
        suggestedCommand: "browsermcp daemon restart",
      });
      addAction({
        code: "DAEMON_NEEDS_UPGRADE",
        command: "browsermcp daemon restart",
        description: "Restart the daemon to upgrade to the current CLI build.",
        autoFixable: true,
      });
    } else if (d.versionMismatch) {
      issues.push({
        severity: "warn",
        code: "DAEMON_VERSION_MISMATCH",
        message: `Daemon on port ${d.port} is version ${d.version} (protocol ${d.protocol}), which differs from CLI ${options.currentVersion} (protocol ${RELAY_PROTOCOL_VERSION}). Run \`browsermcp daemon restart\` if unexpected.`,
        suggestedCommand: "browsermcp daemon restart",
      });
      addAction({
        code: "DAEMON_VERSION_MISMATCH",
        command: "browsermcp daemon restart",
        description: "Restart the daemon to match the installed CLI version.",
        autoFixable: false,
      });
    }
    if (
      localDaemonMtimeMs !== undefined &&
      typeof d.uptimeMs === "number" &&
      localDaemonMtimeMs > Date.now() - d.uptimeMs + 2_000
    ) {
      issues.push({
        severity: "error",
        code: "DAEMON_STALE_BUILD",
        message: `Daemon on port ${d.port} started before the local dist/daemon.js was rebuilt (${new Date(localDaemonMtimeMs).toISOString()}). Run \`browsermcp daemon restart\` or \`browsermcp doctor --fix\`.`,
        suggestedCommand: "browsermcp daemon restart",
      });
      addAction({
        code: "DAEMON_STALE_BUILD",
        command: "browsermcp daemon restart",
        description:
          "Restart the daemon so it loads the newly built dist/daemon.js.",
        autoFixable: true,
      });
    }
    if ((d.unhandledRejections ?? 0) > 0) {
      issues.push({
        severity: "warn",
        code: "UNHANDLED_REJECTIONS",
        message: `Daemon on port ${d.port} logged ${d.unhandledRejections} unhandledRejection event(s).`,
      });
    }
  }
  for (const p of ports) {
    if (p.status === "other-program") {
      issues.push({
        severity: "error",
        code: "PORT_HELD_BY_OTHER_PROGRAM",
        message: `Port ${p.port} is held by another program.`,
        suggestedCommand: "browsermcp daemon status --all",
      });
      addAction({
        code: "PORT_HELD_BY_OTHER_PROGRAM",
        command: "browsermcp daemon start --port 9011",
        description: `Free port ${p.port} or use an alternate port (9011/9012).`,
        autoFixable: false,
      });
    }
  }
  for (const file of stateFiles) {
    if (
      (file.kind === "daemon-starting" || file.kind === "daemon-start-lock") &&
      file.stale
    ) {
      issues.push({
        severity: "warn",
        code: "ZOMBIE_STARTING_FILE",
        message: `Stale starting lock ${file.name} (dead pid ${file.pid ?? "?"}); run \`browsermcp doctor --fix\` or it will be auto-cleaned on next daemon start.`,
        suggestedCommand: "browsermcp doctor --fix",
      });
      addAction({
        code: "ZOMBIE_STARTING_FILE",
        command: "browsermcp doctor --fix",
        description:
          "Remove stale startup lock files left by crashed processes.",
        autoFixable: true,
      });
    }
    if (file.kind === "daemon-info" && file.legacyDefault) {
      issues.push({
        severity: "warn",
        code: "LEGACY_DEFAULT_INFO_FILE",
        message: `Legacy ${file.name} detected alongside default port ${DEFAULT_RELAY_PORT}; restart daemon to consolidate into daemon.json.`,
        suggestedCommand: "browsermcp daemon restart",
      });
      addAction({
        code: "LEGACY_DEFAULT_INFO_FILE",
        command: "browsermcp daemon restart",
        description:
          "Restart daemon to consolidate legacy daemon-9010.json into daemon.json.",
        autoFixable: true,
      });
    }
    if (
      file.kind === "daemon-info" &&
      file.stale &&
      !file.legacyDefault &&
      !file.alive
    ) {
      issues.push({
        severity: "warn",
        code: "STALE_DAEMON_INFO",
        message: `Stale daemon state file ${file.name} (pid ${file.pid ?? "?"} is not answering on port ${file.port ?? "?"}). Run \`browsermcp doctor --fix\` to clean up.`,
        suggestedCommand: "browsermcp doctor --fix",
      });
      addAction({
        code: "STALE_DAEMON_INFO",
        command: "browsermcp doctor --fix",
        description: "Remove stale daemon info files for dead processes.",
        autoFixable: true,
      });
    }
  }
  if (runningDaemons.length > 0 && instances.length === 0) {
    issues.push({
      severity: "error",
      code: "NO_CONNECTED_BROWSER",
      message:
        "Daemon is running, but no Browser MCP Chrome/Edge extension is connected.",
    });
    addAction({
      code: "NO_CONNECTED_BROWSER",
      description:
        "Open Chrome/Edge with the Browser MCP extension enabled, or reload it in chrome://extensions.",
      autoFixable: false,
    });
  }
  for (const inst of instances) {
    const label = String(
      inst.label ?? inst.name ?? inst.instanceId ?? "browser",
    );
    if (inst.connected && inst.pairing === "pending") {
      issues.push({
        severity: "error",
        code: "BROWSER_PENDING_ALLOW",
        message: `Browser ${JSON.stringify(label)} is waiting for Allow in the extension popup.`,
      });
      addAction({
        code: "BROWSER_PENDING_ALLOW",
        description: `Click Allow in the Browser MCP extension popup for ${JSON.stringify(label)}.`,
        autoFixable: false,
      });
    }
    if (inst.connected && inst.paused) {
      issues.push({
        severity: "error",
        code: "BROWSER_PAUSED",
        message: `Browser ${JSON.stringify(label)} is paused; click Resume in the extension popup.`,
      });
      addAction({
        code: "BROWSER_PAUSED",
        description: `Click Resume in the Browser MCP extension popup for ${JSON.stringify(label)}.`,
        autoFixable: false,
      });
    }
    if (inst.connected && Array.isArray(inst.capabilities)) {
      const present = new Set(
        inst.capabilities.filter((c): c is string => typeof c === "string"),
      );
      const missing = EXPECTED_EXTENSION_CAPABILITIES.filter(
        (cap) => !present.has(cap),
      );
      if (missing.length > 0) {
        issues.push({
          severity: "error",
          code: "EXTENSION_CAPABILITY_MISSING",
          message: `Browser ${JSON.stringify(label)} is missing extension capabilities [${missing.join(", ")}]. Rebuild the extension (\`pnpm --filter @browsermcp/extension build\`) and reload it in chrome://extensions.`,
          suggestedCommand: "pnpm --filter @browsermcp/extension build",
        });
        addAction({
          code: "EXTENSION_CAPABILITY_MISSING",
          command: "pnpm --filter @browsermcp/extension build",
          description: `Rebuild the extension and click Reload in chrome://extensions for ${JSON.stringify(label)}.`,
          autoFixable: false,
        });
      }
    }
  }

  if (
    runningDaemons.length > 0 &&
    defaultInstance?.instanceId &&
    defaultInstance.online === false
  ) {
    const defName = defaultInstance.browserName
      ? ` (${defaultInstance.browserName})`
      : "";
    const fbDesc = resolvedDefault?.instanceId
      ? `; new sessions fall back to ${resolvedDefault.instanceId}${resolvedDefault.name ? ` (${resolvedDefault.name})` : ""}`
      : "";
    issues.push({
      severity: "warn",
      code: "DEFAULT_INSTANCE_OFFLINE",
      message: `Global default browser ${defaultInstance.instanceId}${defName} is offline${fbDesc}.`,
      suggestedCommand: "browsermcp instance default --clear",
    });
    addAction({
      code: "DEFAULT_INSTANCE_OFFLINE",
      command: "browsermcp instance list",
      description:
        "Bring the default browser online or update the global default with `browsermcp instance default <id>`.",
      autoFixable: false,
    });
  }

  const hasErrors = issues.some((i) => i.severity === "error");

  return {
    ok: !hasErrors,
    healthy: issues.length === 0,
    cliVersion: options.currentVersion,
    protocolVersion: RELAY_PROTOCOL_VERSION,
    clientProtocolVersion: CLIENT_PROTOCOL_VERSION,
    nodeVersion: process.version,
    home: options.home,
    ports,
    stateFiles,
    daemons,
    ...(defaultInstance !== undefined ? { defaultInstance } : {}),
    ...(resolvedDefault !== undefined ? { resolvedDefault } : {}),
    instances,
    attachedTabs,
    extensionDiagnostics,
    issues,
    suggestedActions,
  };
}

export async function runDoctor(
  options: RunDoctorOptions,
): Promise<DoctorReport> {
  const initial = await collectDoctorReport(options);
  if (!options.fix) {
    return initial;
  }

  const fixesApplied: DoctorFixResult[] = [];
  if (initial.issues.some((i) => i.code === "SANDBOX_LOOPBACK_ISOLATED")) {
    fixesApplied.push({
      code: "SANDBOX_LOOPBACK_ISOLATED",
      action: "skip-sandbox",
      ok: false,
      message:
        "Refused to clean state files or restart daemon because a live host daemon PID was detected with unreachable loopback (network sandbox isolation).",
    });
    return { ...initial, fixesApplied };
  }

  for (const file of initial.stateFiles) {
    const isCleanableLock =
      (file.kind === "daemon-starting" || file.kind === "daemon-start-lock") &&
      file.stale === true &&
      file.alive !== true;
    const isCleanableInfo =
      file.kind === "daemon-info" &&
      file.stale === true &&
      file.alive !== true &&
      !file.legacyDefault;
    if (!isCleanableLock && !isCleanableInfo) {
      continue;
    }
    try {
      rmSync(file.path, { force: true });
      fixesApplied.push({
        code: isCleanableLock ? "ZOMBIE_STARTING_FILE" : "STALE_DAEMON_INFO",
        action: "remove-stale-file",
        ok: true,
        path: file.path,
        message: `Removed stale state file ${file.name}.`,
      });
    } catch (error) {
      fixesApplied.push({
        code: isCleanableLock ? "ZOMBIE_STARTING_FILE" : "STALE_DAEMON_INFO",
        action: "remove-stale-file",
        ok: false,
        path: file.path,
        message: `Failed to remove ${file.name}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  const needsRestart = initial.issues.some(
    (i) =>
      i.code === "DAEMON_STALE_BUILD" ||
      i.code === "DAEMON_NEEDS_UPGRADE" ||
      i.code === "LEGACY_DEFAULT_INFO_FILE",
  );
  if (needsRestart) {
    if (options.restartDaemon) {
      try {
        const res = await options.restartDaemon();
        fixesApplied.push({
          code: "DAEMON_RESTART",
          action: "restart-daemon",
          ok: res.ok,
          message:
            res.detail ??
            (res.ok
              ? "Restarted daemon to load the latest build."
              : "Failed to restart daemon."),
        });
      } catch (error) {
        fixesApplied.push({
          code: "DAEMON_RESTART",
          action: "restart-daemon",
          ok: false,
          message: `Daemon restart failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    } else {
      fixesApplied.push({
        code: "DAEMON_RESTART",
        action: "restart-daemon",
        ok: false,
        message:
          "Run `browsermcp daemon restart` to reload the daemon (no restart callback configured).",
      });
    }
  }

  const after = await collectDoctorReport(options);
  return { ...after, fixesApplied };
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `Browser MCP Doctor (${report.healthy ? "healthy" : `${report.issues.length} issue(s)`})`,
    `CLI: ${report.cliVersion} (relay protocol ${report.protocolVersion}, client protocol ${report.clientProtocolVersion}, Node ${report.nodeVersion})`,
    `Home: ${report.home}`,
    "Ports:",
  ];

  for (const p of report.ports) {
    const detail =
      p.status === "our-daemon" || p.status === "other-daemon"
        ? `pid=${p.pid} version=${p.version} protocol=${p.protocol}${p.needsUpgrade ? " [needsUpgrade]" : ""}`
        : "";
    lines.push(`  ${p.port}  ${p.status}${detail ? `  ${detail}` : ""}`);
  }

  lines.push("State files:");
  if (report.stateFiles.length === 0) {
    lines.push("  (none)");
  } else {
    for (const file of report.stateFiles) {
      const flags: string[] = [];
      if (file.port !== undefined) flags.push(`port=${file.port}`);
      if (file.pid !== undefined) flags.push(`pid=${file.pid}`);
      if (file.version) flags.push(`version=${file.version}`);
      if (file.stale) flags.push("stale");
      if (file.legacyDefault) flags.push("legacy-9010");
      lines.push(
        `  ${file.name}${flags.length ? `  (${flags.join(", ")})` : ""}`,
      );
    }
  }

  if (report.defaultInstance) {
    const def = report.defaultInstance;
    if (def.instanceId) {
      const defName = def.browserName ? ` (${def.browserName})` : "";
      const state = def.online === false ? "offline" : "online";
      const fb =
        def.online === false && report.resolvedDefault?.instanceId
          ? ` -> fallback ${report.resolvedDefault.instanceId}${report.resolvedDefault.name ? ` (${report.resolvedDefault.name})` : ""}`
          : "";
      lines.push(
        `Default instance: ★ ${def.instanceId}${defName} [${state}${fb}]`,
      );
    } else if (report.resolvedDefault?.instanceId) {
      lines.push(
        `Default instance: (none persisted; auto -> ${report.resolvedDefault.instanceId}${report.resolvedDefault.name ? ` (${report.resolvedDefault.name})` : ""})`,
      );
    } else {
      lines.push("Default instance: (none)");
    }
  }

  lines.push(`Instances (${report.instances.length}):`);
  if (report.instances.length === 0) {
    lines.push("  (none connected)");
  } else {
    for (const inst of report.instances) {
      const isGlobalDefault = Boolean(inst.isGlobalDefault);
      const marker = isGlobalDefault ? "★" : inst.isDefault ? "*" : " ";
      const state = !inst.connected
        ? "disconnected"
        : inst.pairing === "pending"
          ? "pending-allow"
          : inst.paused
            ? "paused"
            : "ready";
      const caps = Array.isArray(inst.capabilities)
        ? (inst.capabilities as string[]).join(",")
        : "";
      const winCount =
        typeof inst.windowCount === "number"
          ? `  windows=${inst.windowCount}`
          : "";
      const inFlight =
        typeof inst.inFlightRequests === "number" && inst.inFlightRequests > 0
          ? `  inFlight=${inst.inFlightRequests}`
          : "";
      const defaultTag = isGlobalDefault ? "  [★ default]" : "";
      lines.push(
        `  ${marker} ${String(inst.instanceId)}  ${JSON.stringify(inst.label ?? inst.name ?? "")}  ${state}  tabs=${String(inst.tabCount ?? inst.tabs ?? 0)}${winCount}${inFlight}${caps ? `  caps=[${caps}]` : ""}${defaultTag}`,
      );
    }
  }

  lines.push(`Attached debugger tabs (${report.attachedTabs.length}):`);
  if (report.attachedTabs.length === 0) {
    lines.push("  (none)");
  } else {
    for (const tab of report.attachedTabs) {
      lines.push(
        `  tab ${tab.tabId} (chrome ${tab.chromeTabId}, ${tab.instanceId})  ${tab.url || "(untitled)"}`,
      );
    }
  }

  if (report.extensionDiagnostics.length > 0) {
    lines.push("Extension diagnostics:");
    for (const entry of report.extensionDiagnostics) {
      if (entry.diagnostics) {
        const d = entry.diagnostics;
        lines.push(
          `  ${entry.instanceId} (${entry.label}): ext=${d.extensionVersion} proto=${d.protocolVersion} reconnects=${d.reconnectCount} attached=${d.attachedTabIds.length} lastDisconnect=${d.lastDisconnectReason ?? "none"} events=${d.recentEvents.length}`,
        );
        for (const ev of d.recentEvents.slice(-5)) {
          lines.push(
            `    - [${new Date(ev.ts).toISOString()}] ${ev.level ?? "info"} ${ev.type}${ev.detail ? `: ${ev.detail}` : ""}`,
          );
        }
      } else {
        lines.push(
          `  ${entry.instanceId} (${entry.label}): ${entry.error ?? "unavailable"}`,
        );
      }
    }
  }

  if (report.fixesApplied && report.fixesApplied.length > 0) {
    lines.push("Fixes applied:");
    for (const fix of report.fixesApplied) {
      lines.push(`  [${fix.ok ? "ok" : "skip"}] ${fix.code}: ${fix.message}`);
    }
  }

  if (report.issues.length > 0) {
    lines.push("Issues:");
    for (const issue of report.issues) {
      lines.push(`  [${issue.severity}] ${issue.code}: ${issue.message}`);
    }
  }

  if (report.suggestedActions.length > 0) {
    lines.push("Suggested actions:");
    for (const action of report.suggestedActions) {
      const cmd = action.command ? ` (${action.command})` : "";
      lines.push(`  - ${action.code}: ${action.description}${cmd}`);
    }
  }

  return lines.join("\n");
}
