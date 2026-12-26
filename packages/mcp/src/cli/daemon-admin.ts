import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import {
  RELAY_PORTS,
  RELAY_PROTOCOL_VERSION,
  RelayPaths,
} from "@browsermcp/protocol";

import {
  CLIENT_PROTOCOL_VERSION,
  type DaemonInfo,
  type DefaultInstanceRecord,
  type ResolvedDefaultBrowser,
} from "@/contracts";
import { fetchStatus, readDaemonInfo } from "@/daemon/info";
import { daemonInfoPath, isDefaultRelayPort } from "@/daemon/paths";
import { compareVersions } from "@/version";

const RELAY_HOST = "127.0.0.1";

export type DaemonStatusEntry = {
  port: number;
  running: boolean;
  pid: number | null;
  version: string | null;
  protocol: number | null;
  minProtocol: number | null;
  needsUpgrade: boolean;
  versionMismatch?: boolean;
  hasToken: boolean;
  staleInfo: boolean;
  infoFile?: string;
  connectedInstances?: number;
  defaultInstance?: DefaultInstanceRecord;
  resolvedDefault?: ResolvedDefaultBrowser | null;
};

type HealthSummaryPayload = {
  connectedInstances?: number;
  defaultInstance?: DefaultInstanceRecord;
  resolvedDefault?: ResolvedDefaultBrowser | null;
};

async function fetchHealthSummary(
  port: number,
  timeoutMs = 400,
): Promise<HealthSummaryPayload | null> {
  try {
    const response = await fetch(`http://${RELAY_HOST}:${port}/api/v1/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const data = (await response.json()) as HealthSummaryPayload;
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

type InfoEntry = {
  file: string;
  info: DaemonInfo;
  isDefault: boolean;
};

function readKnownDaemonInfos(home: string): InfoEntry[] {
  const entries: InfoEntry[] = [];
  const defaultFile = daemonInfoPath(home);
  const defaultInfo = readDaemonInfo(defaultFile);
  if (defaultInfo) {
    entries.push({ file: defaultFile, info: defaultInfo, isDefault: true });
  }
  if (!existsSync(home)) {
    return entries;
  }
  for (const name of readdirSync(home)) {
    if (!/^daemon-\d+\.json$/.test(name)) continue;
    const file = path.join(home, name);
    const info = readDaemonInfo(file);
    if (info) {
      entries.push({ file, info, isDefault: false });
    }
  }
  return entries;
}

export async function inspectDaemons(options: {
  home: string;
  port?: number;
  currentVersion: string;
}): Promise<DaemonStatusEntry[]> {
  const infos = readKnownDaemonInfos(options.home);
  const ports =
    options.port !== undefined
      ? [options.port]
      : [
          ...new Set([
            ...RELAY_PORTS,
            ...infos.map((entry) => entry.info.port),
          ]),
        ].sort((a, b) => a - b);

  const results = await Promise.all(
    ports.map(async (port): Promise<DaemonStatusEntry | null> => {
      const status = await fetchStatus(port, 500);
      const preferDefault = isDefaultRelayPort(port);
      const forPort = infos.filter((entry) => entry.info.port === port);
      const matchedInfo =
        (status
          ? (forPort.find(
              (entry) =>
                entry.isDefault === preferDefault &&
                entry.info.pid === status.pid,
            ) ?? forPort.find((entry) => entry.info.pid === status.pid))
          : undefined) ??
        forPort.find((entry) => entry.isDefault === preferDefault) ??
        forPort[0];
      if (!status && !matchedInfo && options.port === undefined) {
        return null;
      }
      const running = status !== null;
      const staleInfo =
        matchedInfo !== undefined &&
        (status === null || status.pid !== matchedInfo.info.pid);
      const needsUpgrade =
        status !== null &&
        (compareVersions(options.currentVersion, status.version) > 0 ||
          (typeof status.protocol === "number" &&
            status.protocol < RELAY_PROTOCOL_VERSION));
      const versionMismatch =
        status !== null &&
        (status.version !== options.currentVersion ||
          (typeof status.protocol === "number" &&
            status.protocol !== RELAY_PROTOCOL_VERSION));
      const health = running ? await fetchHealthSummary(port) : null;

      return {
        port,
        running,
        pid: status?.pid ?? matchedInfo?.info.pid ?? null,
        version: status?.version ?? matchedInfo?.info.version ?? null,
        protocol: status?.protocol ?? null,
        minProtocol: status?.minProtocol ?? null,
        needsUpgrade,
        ...(versionMismatch ? { versionMismatch: true } : {}),
        hasToken: Boolean(matchedInfo && !staleInfo && matchedInfo.info.token),
        staleInfo,
        ...(matchedInfo ? { infoFile: matchedInfo.file } : {}),
        ...(typeof health?.connectedInstances === "number"
          ? { connectedInstances: health.connectedInstances }
          : {}),
        ...(health?.defaultInstance !== undefined
          ? { defaultInstance: health.defaultInstance }
          : {}),
        ...(health?.resolvedDefault !== undefined
          ? { resolvedDefault: health.resolvedDefault }
          : {}),
      };
    }),
  );

  return results.filter((entry): entry is DaemonStatusEntry => entry !== null);
}

export type StoppedDaemon = {
  port: number;
  pid: number;
  version: string | null;
};

export type SkippedDaemon = {
  port: number;
  pid: number;
  reason: string;
};

export type StopDaemonsResult = {
  stopped: StoppedDaemon[];
  skipped: SkippedDaemon[];
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function shutdownOne(info: DaemonInfo): Promise<boolean> {
  await fetch(
    `http://${RELAY_HOST}:${info.port}${RelayPaths.shutdown}?token=${encodeURIComponent(info.token)}`,
    { method: "POST", signal: AbortSignal.timeout(15_000) },
  ).catch(() => {});

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const status = await fetchStatus(info.port, 300);
    if (!status || status.pid !== info.pid) {
      return true;
    }
    await sleep(100);
  }
  return false;
}

export async function stopDaemons(options: {
  home: string;
  port?: number;
  all?: boolean;
  currentVersion: string;
}): Promise<StopDaemonsResult> {
  const infos = readKnownDaemonInfos(options.home);
  const inspected = await inspectDaemons({
    home: options.home,
    port: options.all ? undefined : options.port,
    currentVersion: options.currentVersion,
  });

  const runningEntries = inspected.filter((entry) => entry.running);
  const targetEntries = options.all
    ? runningEntries
    : options.port !== undefined
      ? runningEntries.filter((entry) => entry.port === options.port)
      : (() => {
          const defaultInfo = infos.find((item) => item.isDefault);
          if (defaultInfo) {
            return runningEntries.filter(
              (entry) => entry.port === defaultInfo.info.port,
            );
          }
          return runningEntries;
        })();

  const stopped: StoppedDaemon[] = [];
  const skipped: SkippedDaemon[] = [];

  for (const entry of targetEntries) {
    const preferDefault = isDefaultRelayPort(entry.port);
    const infoEntry =
      infos.find(
        (item) =>
          item.isDefault === preferDefault &&
          item.info.port === entry.port &&
          item.info.pid === entry.pid,
      ) ??
      infos.find(
        (item) => item.info.port === entry.port && item.info.pid === entry.pid,
      );

    if (!infoEntry) {
      skipped.push({
        port: entry.port,
        pid: entry.pid ?? 0,
        reason: `no shutdown token in ${options.home}`,
      });
      continue;
    }

    const done = await shutdownOne(infoEntry.info);
    if (done) {
      stopped.push({
        port: entry.port,
        pid: entry.pid ?? infoEntry.info.pid,
        version: entry.version,
      });
    } else {
      skipped.push({
        port: entry.port,
        pid: entry.pid ?? infoEntry.info.pid,
        reason: "daemon did not exit within 10s",
      });
    }
  }

  return { stopped, skipped };
}

export function formatDaemonStatusList(entries: DaemonStatusEntry[]): string {
  const active = entries.filter((e) => e.running || e.infoFile);
  if (active.length === 0) {
    return "(no running Browser MCP daemons)";
  }
  return active
    .map((entry) => {
      const state = entry.running ? "running" : "stale-info";
      const pid = entry.pid !== null ? `pid=${entry.pid}` : "pid=?";
      const ver = entry.version ? `version=${entry.version}` : "version=?";
      const proto =
        entry.protocol !== null ? `protocol=${entry.protocol}` : "protocol=?";
      const instancesHint =
        entry.running && typeof entry.connectedInstances === "number"
          ? `  instances=${entry.connectedInstances}`
          : "";
      const upgrade = entry.needsUpgrade
        ? "  [needsUpgrade]"
        : entry.versionMismatch
          ? "  [versionMismatch]"
          : "";
      let defaultHint = "";
      if (entry.defaultInstance?.instanceId) {
        const def = entry.defaultInstance;
        const name = def.browserName ? ` (${def.browserName})` : "";
        if (def.online === false) {
          const fb = entry.resolvedDefault;
          const fbDesc = fb?.instanceId
            ? ` -> fallback ${fb.instanceId}${fb.name ? ` (${fb.name})` : ""}`
            : "";
          defaultHint = `  ★ default=${def.instanceId}${name} [offline${fbDesc}]`;
        } else {
          defaultHint = `  ★ default=${def.instanceId}${name}`;
        }
      } else if (entry.resolvedDefault?.instanceId) {
        const fb = entry.resolvedDefault;
        defaultHint = `  default=${fb.instanceId}${fb.name ? ` (${fb.name})` : ""} [auto]`;
      }
      return `  port ${entry.port}  ${state}  ${pid}  ${ver}  ${proto}${instancesHint}${defaultHint}${upgrade}`;
    })
    .join("\n");
}

export function formatVersionReport(
  version: string,
  daemons: DaemonStatusEntry[],
): string {
  const running = daemons.filter((d) => d.running);
  const header = `browsermcp ${version} (relay protocol ${RELAY_PROTOCOL_VERSION}, client protocol ${CLIENT_PROTOCOL_VERSION})`;
  if (running.length === 0) {
    return `${header}\nDaemons: (none running)`;
  }
  return `${header}\nDaemons:\n${formatDaemonStatusList(running)}`;
}
