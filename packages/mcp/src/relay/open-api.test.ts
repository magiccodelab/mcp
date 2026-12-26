import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import WebSocket from "ws";

import {
  CHROME_WEB_STORE_EXTENSION_ID,
  DIAGNOSTICS_CAPABILITY,
  NATIVE_TAB_OPS_CAPABILITY,
  STRUCTURED_ERRORS_CAPABILITY,
  WINDOW_OPS_CAPABILITY,
  type DaemonMessage,
  type ExtensionDiagnostics,
  type ExtensionMessage,
  type NativeCapturedNetworkEntry,
  type NativeTabInfo,
  RELAY_PRODUCT,
  RELAY_PROTOCOL_VERSION,
} from "@browsermcp/protocol";

import { executeCli } from "@/cli/commands";
import { isCursorHidden, runWithCursorVisibility } from "@/commands/actions";
import { type Daemon, startDaemon } from "@/daemon/daemon";
import { readDaemonInfo } from "@/daemon/info";
import { daemonInfoPath } from "@/daemon/paths";
import { rotateApiToken } from "@/relay/api-token";
import { createStubEngine } from "@/testing/stub-engine";

const STORE_ORIGIN = `chrome-extension://${CHROME_WEB_STORE_EXTENSION_ID}`;

type MockExtensionOptions = {
  port: number;
  instanceId?: string;
  label?: string;
  capabilities?: string[];
  initialTabs?: Array<{
    tabId: number;
    url: string;
    title: string;
    origin?: "ai" | "user";
    sessionId?: string;
  }>;
  waitMatched?: boolean;
  /** Optional debounce delay (ms) before emitting `state` after `nativeCreateTab`/`nativeCloseTab` */
  stateDelayMs?: number;
};

type MockExtension = {
  ws: WebSocket;
  receivedMethods: string[];
  receivedRequests: Array<{ method: string; params: Record<string, unknown> }>;
  dragTabOutOfGroup(chromeTabId: number): void;
  close(): void;
};

function connectMockExtension(
  options: MockExtensionOptions,
): Promise<MockExtension> {
  const ws = new WebSocket(`ws://127.0.0.1:${options.port}/extension`, {
    headers: { Origin: STORE_ORIGIN },
  });
  const receivedMethods: string[] = [];
  const receivedRequests: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];

  let nextChromeTabId = 200;
  let nextWindowId = 2;
  const windows = new Map<
    number,
    {
      windowId: number;
      focused: boolean;
      state: "normal" | "minimized" | "maximized" | "fullscreen";
      incognito: boolean;
      aiOwned: boolean;
      width?: number;
    }
  >([
    [
      1,
      {
        windowId: 1,
        focused: true,
        state: "normal",
        incognito: false,
        aiOwned: false,
      },
    ],
  ]);
  const groups = new Map<
    number,
    {
      groupId: number;
      windowId: number;
      title: string;
      color: string;
      collapsed: boolean;
      sessionId?: string;
    }
  >();
  const tabs = new Map<
    number,
    Omit<NativeTabInfo, "origin"> & { origin?: "ai" | "user" }
  >();
  for (const tab of options.initialTabs ?? []) {
    tabs.set(tab.tabId, {
      id: tab.tabId,
      windowId: 1,
      url: tab.url,
      title: tab.title,
      active: false,
      status: "complete",
      groupId: -1,
      origin: tab.origin ?? "user",
      ...(tab.sessionId ? { sessionId: tab.sessionId } : {}),
    });
  }
  const captures = new Map<number, NativeCapturedNetworkEntry[]>();

  const send = (msg: ExtensionMessage) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  const pushState = () => {
    send({
      type: "event",
      event: {
        type: "state",
        data: {
          pairing: "paired",
          paused: false,
          label: options.label ?? "Work Chrome",
          tabs: [...tabs.values()].map((t) => ({
            tabId: t.id,
            windowId: t.windowId,
            url: t.url,
            title: t.title,
            active: t.active,
            pinned: false,
            ...(t.origin ? { origin: t.origin } : {}),
            ...(t.sessionId ? { sessionId: t.sessionId } : {}),
            attached: false,
          })),
        },
      },
    });
  };

  const pushStateLater = () => {
    const delay = options.stateDelayMs ?? 0;
    if (delay > 0) {
      setTimeout(() => pushState(), delay);
    } else {
      pushState();
    }
  };

  const dragTabOutOfGroup = (chromeTabId: number) => {
    const tab = tabs.get(chromeTabId);
    if (!tab) return;
    tabs.set(chromeTabId, {
      ...tab,
      groupId: -1,
      origin: undefined,
      sessionId: undefined,
    });
    send({
      type: "event",
      event: {
        type: "tabAssigned",
        data: { tabId: chromeTabId, sessionId: null },
      },
    });
    pushState();
  };

  return new Promise((resolve, reject) => {
    ws.once("error", reject);
    ws.once("open", () => {
      send({
        type: "hello",
        protocol: RELAY_PROTOCOL_VERSION,
        extensionVersion: "2.4.0",
        browser: {
          name: "Chrome",
          version: "136.0.0.0",
          userAgent: "Chrome/136",
        },
        instanceId: options.instanceId ?? "instance-abc123",
        capabilities: options.capabilities ?? [
          "popupWindows",
          "tabOpened",
          "tabGroups",
          "sessionCleanup",
          NATIVE_TAB_OPS_CAPABILITY,
          DIAGNOSTICS_CAPABILITY,
          WINDOW_OPS_CAPABILITY,
          STRUCTURED_ERRORS_CAPABILITY,
        ],
        challenge: Buffer.alloc(32, 7).toString("base64"),
        state: { tabs: [], paused: false, pairing: "pending" },
      });
    });

    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as DaemonMessage;
      if (msg.type === "ping") {
        send({ type: "pong", id: msg.id });
        return;
      }
      if (msg.type === "welcome") {
        pushState();
        resolve({
          ws,
          receivedMethods,
          receivedRequests,
          dragTabOutOfGroup,
          close: () => ws.close(),
        });
        return;
      }
      if (msg.type !== "request") return;

      receivedMethods.push(msg.method);
      receivedRequests.push({
        method: msg.method,
        params: msg.params as Record<string, unknown>,
      });

      const respond = (result: unknown) =>
        send({ type: "response", id: msg.id, result });
      const fail = (
        error: string,
        extra?: { errorCode?: string; retryable?: boolean },
      ) => send({ type: "response", id: msg.id, error, ...extra });

      try {
        switch (msg.method) {
          case "nativeListWindows": {
            respond({
              windows: [...windows.values()].map((w) => ({
                ...w,
                tabCount: [...tabs.values()].filter(
                  (t) => t.windowId === w.windowId,
                ).length,
              })),
            });
            return;
          }
          case "nativeCreateWindow": {
            const windowId = nextWindowId++;
            const win = {
              windowId,
              focused: msg.params.focused ?? false,
              state: msg.params.state ?? "normal",
              incognito: msg.params.incognito ?? false,
              aiOwned: true,
            };
            windows.set(windowId, win);
            const tabId = nextChromeTabId++;
            const tab: NativeTabInfo = {
              id: tabId,
              windowId,
              url: msg.params.url ?? "about:blank",
              title: `Win ${windowId}`,
              active: true,
              status: "complete",
              groupId: 10,
              origin: "ai",
              ...(msg.params.sessionId
                ? { sessionId: msg.params.sessionId }
                : {}),
            };
            tabs.set(tabId, tab);
            if (msg.params.sessionId) {
              groups.set(10, {
                groupId: 10,
                windowId,
                title: msg.params.groupTitle ?? msg.params.sessionId,
                color: msg.params.groupColor ?? "blue",
                collapsed: false,
                sessionId: msg.params.sessionId,
              });
            }
            respond({
              window: { ...win, tabCount: 1, activeTabId: tabId },
              tab,
            });
            pushStateLater();
            return;
          }
          case "nativeUpdateWindow": {
            const win = windows.get(msg.params.windowId);
            if (!win) {
              return fail(`Window ${msg.params.windowId} not found`, {
                errorCode: "WINDOW_NOT_FOUND",
              });
            }
            if (msg.params.focused !== undefined)
              win.focused = msg.params.focused;
            if (msg.params.width !== undefined) win.width = msg.params.width;
            respond({
              window: {
                ...win,
                tabCount: [...tabs.values()].filter(
                  (t) => t.windowId === win.windowId,
                ).length,
              },
            });
            return;
          }
          case "nativeCloseWindow": {
            const win = windows.get(msg.params.windowId);
            if (!win) {
              return fail(`Window ${msg.params.windowId} not found`, {
                errorCode: "WINDOW_NOT_FOUND",
              });
            }
            const winTabs = [...tabs.values()].filter(
              (t) => t.windowId === win.windowId,
            );
            if (
              (msg.params.forceAiOnly ?? true) &&
              winTabs.some((t) => t.origin !== "ai")
            ) {
              return fail(`Window ${win.windowId} contains user-owned tabs`, {
                errorCode: "USER_WINDOW_PROTECTED",
              });
            }
            const closedTabIds = winTabs.map((t) => t.id);
            for (const id of closedTabIds) tabs.delete(id);
            windows.delete(win.windowId);
            respond({ closed: true, closedTabIds });
            pushStateLater();
            return;
          }
          case "nativeListGroups": {
            respond({
              groups: [...groups.values()].map((g) => ({
                ...g,
                tabIds: [...tabs.values()]
                  .filter(
                    (t) =>
                      t.windowId === g.windowId && t.sessionId === g.sessionId,
                  )
                  .map((t) => t.id),
              })),
            });
            return;
          }
          case "nativeUpdateGroup": {
            const g = groups.get(msg.params.groupId);
            if (!g) {
              return fail(`Group ${msg.params.groupId} not found`, {
                errorCode: "GROUP_NOT_FOUND",
              });
            }
            if (msg.params.title !== undefined) g.title = msg.params.title;
            if (msg.params.collapsed !== undefined)
              g.collapsed = msg.params.collapsed;
            respond({ group: { ...g, tabIds: [] } });
            return;
          }
          case "nativeListTabs": {
            const sid = msg.params.sessionId;
            const list = [...tabs.values()].filter(
              (t) => !sid || t.sessionId === sid,
            );
            respond({ tabs: list });
            return;
          }
          case "nativeGetTab": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            respond({ tab });
            return;
          }
          case "nativeCreateTab": {
            const id = nextChromeTabId++;
            const url = msg.params.url ?? "about:blank";
            const tab: NativeTabInfo = {
              id,
              windowId: 1,
              url,
              title: `Page ${id}`,
              active: false,
              status: "complete",
              groupId: 10,
              origin: "ai",
              sessionId: msg.params.session.id,
            };
            tabs.set(id, tab);
            respond({ tab, redirectChain: [url] });
            pushStateLater();
            return;
          }
          case "nativeNavigateTab": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            const next: NativeTabInfo = {
              ...tab,
              origin: tab.origin ?? "user",
              url: msg.params.url,
              title: `Loaded ${msg.params.url}`,
            };
            tabs.set(tab.id, next);
            pushState();
            respond({ tab: next, redirectChain: [tab.url, msg.params.url] });
            return;
          }
          case "nativeReloadTab": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            respond({ tab, redirectChain: [tab.url] });
            return;
          }
          case "nativeActivateTab": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            const next: NativeTabInfo = {
              ...tab,
              origin: tab.origin ?? "user",
              active: true,
            };
            tabs.set(tab.id, next);
            respond({ tab: next });
            return;
          }
          case "nativeCloseTab": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            if (tab.origin !== "ai") {
              return fail("Only AI-opened tabs can be closed");
            }
            tabs.delete(tab.id);
            respond({ closed: true });
            pushStateLater();
            return;
          }
          case "nativeExecuteScript": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            respond({
              value: {
                echoCode: msg.params.code,
                args: msg.params.args ?? [],
                world: msg.params.world ?? "MAIN",
              },
            });
            return;
          }
          case "nativeInteract": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            respond({
              value: {
                action: msg.params.action,
                params: msg.params.params ?? {},
              },
            });
            return;
          }
          case "nativeWait": {
            const tab = tabs.get(msg.params.tabId);
            if (!tab) return fail(`Tab ${msg.params.tabId} doesn't exist`);
            const matched = options.waitMatched ?? true;
            const entry = captures.get(tab.id)?.[0];
            respond({
              matched,
              tab,
              ...(matched && msg.params.netCaptureMatch && entry
                ? { capture: entry }
                : {}),
            });
            return;
          }
          case "nativeNetArm": {
            const list: NativeCapturedNetworkEntry[] = [
              {
                index: 1,
                url: "https://api.example.com/v1/item?sku=10001",
                method: "GET",
                status: 200,
                contentType: "application/json",
                body: '{"price":199}',
                truncated: false,
                timestamp: Date.now(),
              },
            ];
            captures.set(msg.params.tabId, list);
            respond({ armed: true, tabId: msg.params.tabId });
            return;
          }
          case "nativeNetRead": {
            const all = captures.get(msg.params.tabId) ?? [];
            const filtered = all.filter((e) => {
              if (
                msg.params.sinceIndex !== undefined &&
                e.index <= msg.params.sinceIndex
              ) {
                return false;
              }
              if (msg.params.pattern && !e.url.includes(msg.params.pattern)) {
                return false;
              }
              return true;
            });
            if (msg.params.consume) {
              captures.set(msg.params.tabId, []);
            }
            respond({ entries: filtered, total: all.length });
            return;
          }
          case "nativeNetClear": {
            const prev = captures.get(msg.params.tabId)?.length ?? 0;
            captures.set(msg.params.tabId, []);
            respond({ cleared: prev, disarmed: Boolean(msg.params.disarm) });
            return;
          }
          case "cleanupSession": {
            const closedTabIds: number[] = [];
            const ungroupedTabIds: number[] = [];
            for (const [id, tab] of tabs.entries()) {
              if (tab.sessionId !== msg.params.sessionId) continue;
              if (tab.origin === "ai") {
                tabs.delete(id);
                closedTabIds.push(id);
              } else {
                ungroupedTabIds.push(id);
              }
            }
            pushState();
            respond({ closedTabIds, ungroupedTabIds });
            return;
          }
          case "getDiagnostics": {
            const diagnostics: ExtensionDiagnostics = {
              extensionVersion: "2.7.0",
              protocolVersion: RELAY_PROTOCOL_VERSION,
              instanceId: options.instanceId ?? "instance-abc123",
              swStartedAt: Date.now() - 1000,
              wsConnectedAt: Date.now() - 500,
              reconnectCount: 1,
              lastDisconnectReason: "1006",
              attachedTabIds: [],
              recentEvents: [
                { ts: Date.now(), type: "ws_connected", level: "info" },
              ],
            };
            respond(diagnostics);
            return;
          }
          default:
            fail(`Unknown request: ${msg.method}`);
        }
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    });
  });
}

function httpRequest(
  port: number,
  options: {
    path: string;
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: unknown;
}> {
  return new Promise((resolve, reject) => {
    const payload =
      options.body !== undefined
        ? typeof options.body === "string"
          ? options.body
          : JSON.stringify(options.body)
        : undefined;
    const headers: Record<string, string> = {
      ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers,
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          let json: unknown = null;
          try {
            json = body ? JSON.parse(body) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            body,
            json,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port >= 9009 && port <= 9012 ? await freePort() : port;
}

describe("Open API v1 & native zero-debugger channel", () => {
  let home: string;
  const daemons: Daemon[] = [];
  const extensions: MockExtension[] = [];
  const pids = new Set<number>();

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "browsermcp-openapi-"));
  });

  afterEach(async () => {
    for (const ext of extensions.splice(0)) {
      ext.close();
    }
    for (const daemon of daemons.splice(0)) {
      await daemon.stop("test over");
    }
    for (const pid of pids) {
      try {
        process.kill(pid);
      } catch {
        // already stopped
      }
    }
    pids.clear();
    rmSync(home, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  async function startTestDaemon(
    overrides: Partial<Parameters<typeof startDaemon>[0]> = {},
  ) {
    const daemon = await startDaemon({
      home,
      ...(overrides.port !== undefined
        ? { port: overrides.port }
        : { ports: [0] }),
      version: "2.6.0",
      createEngine: createStubEngine,
      log: () => {},
      env: {},
      ...overrides,
    });
    daemons.push(daemon);
    return daemon;
  }

  it("exposes public /api/v1/health and valid OpenAPI 3.1.0 spec without auth, while blocking bad Host and Origin", async () => {
    const daemon = await startTestDaemon();
    const ext = await connectMockExtension({ port: daemon.port });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const health = await httpRequest(daemon.port, { path: "/api/v1/health" });
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({
      ok: true,
      product: RELAY_PRODUCT,
      version: "2.6.0",
      protocol: RELAY_PROTOCOL_VERSION,
      port: daemon.port,
      pid: process.pid,
      connectedInstances: 1,
      activeSessions: 0,
      instances: [
        expect.objectContaining({
          instanceId: "instance-abc123",
          name: "Work Chrome",
          connected: true,
          tabCount: 0,
          isDefault: true,
          capabilities: expect.arrayContaining([NATIVE_TAB_OPS_CAPABILITY]),
        }),
      ],
    });

    const specRes = await httpRequest(daemon.port, {
      path: "/api/v1/openapi.json",
    });
    expect(specRes.status).toBe(200);
    const spec = specRes.json as {
      openapi: string;
      paths: Record<string, unknown>;
      components: { securitySchemes: Record<string, unknown> };
    };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.components.securitySchemes).toHaveProperty("bearerAuth");
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining([
        "/api/v1/health",
        "/api/v1/openapi.json",
        "/api/v1/instances",
        "/api/v1/sessions",
        "/api/v1/sessions/{id}",
        "/api/v1/sessions/{id}/tabs",
        "/api/v1/sessions/{id}/commands",
        "/api/v1/tabs",
        "/api/v1/tabs/{tabId}",
        "/api/v1/tabs/{tabId}/navigate",
        "/api/v1/tabs/{tabId}/reload",
        "/api/v1/tabs/{tabId}/activate",
        "/api/v1/tabs/{tabId}/execute",
        "/api/v1/tabs/{tabId}/interact",
        "/api/v1/tabs/{tabId}/wait",
        "/api/v1/tabs/{tabId}/network/arm",
        "/api/v1/tabs/{tabId}/network/captures",
      ]),
    );

    // DNS rebinding Host protection
    const badHost = await httpRequest(daemon.port, {
      path: "/api/v1/health",
      headers: { Host: `evil.example:${daemon.port}` },
    });
    expect(badHost.status).toBe(403);
    expect(badHost.json).toMatchObject({
      error: { code: "FORBIDDEN_HOST" },
    });

    // Cross-origin protection even on public endpoints and chrome-extension origins
    const webOrigin = await httpRequest(daemon.port, {
      path: "/api/v1/health",
      headers: { Origin: "https://evil.example" },
    });
    expect(webOrigin.status).toBe(403);
    expect(webOrigin.json).toMatchObject({
      error: { code: "FORBIDDEN_ORIGIN" },
    });

    const extOrigin = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
      headers: {
        Origin: STORE_ORIGIN,
        Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
      },
    });
    expect(extOrigin.status).toBe(403);
    expect(extOrigin.json).toMatchObject({
      error: { code: "FORBIDDEN_ORIGIN" },
    });

    // Empty Origin header (`Origin:`) must also be rejected
    const emptyOrigin = await httpRequest(daemon.port, {
      path: "/api/v1/health",
      headers: { Origin: "" },
    });
    expect(emptyOrigin.status).toBe(403);
    expect(emptyOrigin.json).toMatchObject({
      error: { code: "FORBIDDEN_ORIGIN" },
    });
  });

  it("enforces Bearer auth with persistent API token, dynamic daemon.json token, and live rotation", async () => {
    const daemon = await startTestDaemon({ reconnectGraceMs: 100 });
    const apiToken = daemon.tokenStore.activeInfo.token;
    const daemonToken = readDaemonInfo(daemonInfoPath(home))!.token;

    const noAuth = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers["www-authenticate"]).toContain("Bearer");
    expect(noAuth.json).toMatchObject({ error: { code: "UNAUTHORIZED" } });

    const wrongAuth = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
      headers: { Authorization: "Bearer totally-wrong" },
    });
    expect(wrongAuth.status).toBe(401);

    const okApi = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(okApi.status).toBe(200);

    const okDaemon = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
      headers: { Authorization: `Bearer ${daemonToken}` },
    });
    expect(okDaemon.status).toBe(200);

    // Live token rotation rejects old API token and accepts new one immediately
    const rotated = rotateApiToken(home, {});
    const oldRejected = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    expect(oldRejected.status).toBe(401);

    const newAccepted = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
      headers: { Authorization: `Bearer ${rotated.token}` },
    });
    expect(newAccepted.status).toBe(200);
  });

  it("runs full native zero-debugger tab, execute, interact, wait, and network capture lifecycle without ever attaching debugger", async () => {
    const daemon = await startTestDaemon();
    const ext = await connectMockExtension({
      port: daemon.port,
      initialTabs: [
        {
          tabId: 10,
          url: "https://mail.example.com/",
          title: "User Inbox",
          origin: "user",
        },
      ],
    });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };

    // 1. Create native session
    const sessRes = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "jd-task", groupTitle: "JD Collector", groupColor: "orange" },
    });
    expect(sessRes.status).toBe(201);
    expect(sessRes.json).toMatchObject({
      session: {
        id: "jd-task",
        name: "JD Collector",
        kind: "api",
        mode: "native",
        groupColor: "orange",
      },
    });

    // 2. Create AI tab in session
    const createTabRes = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions/jd-task/tabs",
      headers: auth,
      body: { url: "https://item.jd.com/10001.html", waitUntil: "complete" },
    });
    expect(createTabRes.status).toBe(201);
    const created = createTabRes.json as {
      tab: { id: number; tabId: number; origin: string; url: string };
      redirectChain: string[];
    };
    expect(created.tab.origin).toBe("ai");
    expect(created.tab.url).toBe("https://item.jd.com/10001.html");
    expect(created.redirectChain).toEqual(["https://item.jd.com/10001.html"]);
    const aiTabId = created.tab.id;

    // 3. List & get tab
    const listRes = await httpRequest(daemon.port, {
      path: "/api/v1/tabs?sessionId=jd-task",
      headers: auth,
    });
    expect(listRes.status).toBe(200);
    expect(listRes.json).toMatchObject({
      tabs: [expect.objectContaining({ id: aiTabId, origin: "ai" })],
    });

    const getRes = await httpRequest(daemon.port, {
      path: `/api/v1/tabs/${aiTabId}`,
      headers: auth,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.json).toMatchObject({ tab: { id: aiTabId } });

    // 4. Navigate, reload, activate
    const navRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${aiTabId}/navigate`,
      headers: auth,
      body: { url: "https://item.jd.com/10002.html", waitUntil: "complete" },
    });
    expect(navRes.status).toBe(200);
    expect(navRes.json).toMatchObject({
      tab: { id: aiTabId, url: "https://item.jd.com/10002.html" },
      redirectChain: [
        "https://item.jd.com/10001.html",
        "https://item.jd.com/10002.html",
      ],
    });

    const reloadRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${aiTabId}/reload`,
      headers: auth,
      body: { bypassCache: true },
    });
    expect(reloadRes.status).toBe(200);

    const activateRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${aiTabId}/activate`,
      headers: auth,
      body: { focusWindow: true },
    });
    expect(activateRes.status).toBe(200);
    expect(activateRes.json).toMatchObject({ ok: true, tab: { active: true } });

    // 5. Execute & interact
    const execRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${aiTabId}/execute`,
      headers: auth,
      body: { code: "(x) => x * 2", args: [21], world: "MAIN" },
    });
    expect(execRes.status).toBe(200);
    expect(execRes.json).toEqual({
      value: { echoCode: "(x) => x * 2", args: [21], world: "MAIN" },
    });

    const interactRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${aiTabId}/interact`,
      headers: auth,
      body: { action: "scroll", params: { direction: "down", distance: 600 } },
    });
    expect(interactRes.status).toBe(200);
    expect(interactRes.json).toEqual({
      value: { action: "scroll", params: { direction: "down", distance: 600 } },
    });

    // 6. Network arm, wait, read, clear
    const armRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${aiTabId}/network/arm`,
      headers: auth,
      body: { urlPatterns: ["api.example.com"] },
    });
    expect(armRes.status).toBe(200);
    expect(armRes.json).toEqual({ ok: true, armed: true, tabId: aiTabId });

    const waitRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${aiTabId}/wait`,
      headers: auth,
      body: { netCaptureMatch: "api.example.com", timeoutMs: 5000 },
    });
    expect(waitRes.status).toBe(200);
    expect(waitRes.json).toMatchObject({
      matched: true,
      tab: { id: aiTabId },
      capture: { status: 200, body: '{"price":199}' },
    });

    const readRes = await httpRequest(daemon.port, {
      path: `/api/v1/tabs/${aiTabId}/network/captures?pattern=api.example.com&sinceIndex=0&consume=true`,
      headers: auth,
    });
    expect(readRes.status).toBe(200);
    expect(readRes.json).toMatchObject({
      entries: [expect.objectContaining({ index: 1, status: 200 })],
      total: 1,
    });

    const clearRes = await httpRequest(daemon.port, {
      method: "DELETE",
      path: `/api/v1/tabs/${aiTabId}/network/captures?disarm=true`,
      headers: auth,
    });
    expect(clearRes.status).toBe(200);
    expect(clearRes.json).toEqual({ ok: true, cleared: 0, disarmed: true });

    // 7. Immutable user-tab close protection (tab 10 is origin: "user")
    const closeUserRes = await httpRequest(daemon.port, {
      method: "DELETE",
      path: "/api/v1/tabs/10",
      headers: auth,
    });
    expect(closeUserRes.status).toBe(403);
    expect(closeUserRes.json).toMatchObject({
      error: { code: "USER_TAB_PROTECTED" },
    });
    expect(ext.receivedMethods).not.toContain("nativeCloseTab");

    // 8. Close AI tab & close session
    const closeAiRes = await httpRequest(daemon.port, {
      method: "DELETE",
      path: `/api/v1/tabs/${aiTabId}`,
      headers: auth,
    });
    expect(closeAiRes.status).toBe(200);
    expect(closeAiRes.json).toEqual({ ok: true, closed: true, tabId: aiTabId });

    const delSessRes = await httpRequest(daemon.port, {
      method: "DELETE",
      path: "/api/v1/sessions/jd-task",
      headers: auth,
    });
    expect(delSessRes.status).toBe(200);

    // CRITICAL ANTI-DETECTION ASSERTION: zero chrome.debugger attach or CDP commands ever sent!
    expect(ext.receivedMethods).not.toContain("attach");
    expect(ext.receivedMethods).not.toContain("cdp");
  });

  it("returns 501 EXTENSION_CAPABILITY_MISSING when connected extension lacks nativeTabOps", async () => {
    const daemon = await startTestDaemon();
    const ext = await connectMockExtension({
      port: daemon.port,
      capabilities: [
        "popupWindows",
        "tabOpened",
        "tabGroups",
        "sessionCleanup",
      ],
    });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };

    const listRes = await httpRequest(daemon.port, {
      path: "/api/v1/tabs",
      headers: auth,
    });
    expect(listRes.status).toBe(501);
    expect(listRes.json).toMatchObject({
      error: { code: "EXTENSION_CAPABILITY_MISSING" },
    });

    await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "s1" },
    });
    const tabRes = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions/s1/tabs",
      headers: auth,
      body: { url: "https://example.com" },
    });
    expect(tabRes.status).toBe(501);
    expect(tabRes.json).toMatchObject({
      error: { code: "EXTENSION_CAPABILITY_MISSING" },
    });
  });

  it("guards /commands on native sessions and executes on auto and debugger sessions", async () => {
    const daemon = await startTestDaemon({ reconnectGraceMs: 100 });
    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };

    await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "native-only" },
    });
    const blocked = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions/native-only/commands",
      headers: auth,
      body: { commands: "echo hi" },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.json).toMatchObject({
      error: { code: "SESSION_MODE_MISMATCH" },
    });

    const autoSess = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "auto-sess", mode: "auto" },
    });
    expect(autoSess.status).toBe(201);
    expect(autoSess.json).toMatchObject({
      session: { id: "auto-sess", mode: "auto" },
    });
    const autoOk = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions/auto-sess/commands",
      headers: auth,
      body: { commands: "echo from-auto" },
    });
    expect(autoOk.status).toBe(200);
    expect(autoOk.json).toMatchObject({
      ok: true,
      steps: [expect.objectContaining({ ok: true, output: "from-auto" })],
    });

    await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "dbg", mode: "debugger" },
    });
    const ok = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions/dbg/commands",
      headers: auth,
      body: { commands: "echo hello-world", showCursor: false },
    });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({
      ok: true,
      sessionId: "dbg",
      steps: [expect.objectContaining({ ok: true, output: "hello-world" })],
    });
  });

  it("waits on GET /api/v1/instances via whenReady (unless ?noWait=1) and serves /api/v1/diagnostics", async () => {
    const daemon = await startTestDaemon({ reconnectGraceMs: 2000 });
    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };

    // ?noWait=1 returns immediately even before any extension connects
    const t0 = Date.now();
    const fast = await httpRequest(daemon.port, {
      path: "/api/v1/instances?noWait=1",
      headers: auth,
    });
    expect(fast.status).toBe(200);
    expect(fast.json).toMatchObject({
      instances: [],
      defaultInstance: { instanceId: null },
      resolvedDefault: null,
    });
    expect(Date.now() - t0).toBeLessThan(500);

    // Connect an extension 150ms later; default GET /api/v1/instances waits transparently
    setTimeout(() => {
      void connectMockExtension({ port: daemon.port }).then((ext) => {
        extensions.push(ext);
      });
    }, 150);

    const waited = await httpRequest(daemon.port, {
      path: "/api/v1/instances",
      headers: auth,
    });
    expect(waited.status).toBe(200);
    expect(waited.json).toMatchObject({
      instances: [
        expect.objectContaining({
          instanceId: "instance-abc123",
          connected: true,
        }),
      ],
    });

    const diag = await httpRequest(daemon.port, {
      path: "/api/v1/diagnostics?noWait=1&maxEvents=10",
      headers: auth,
    });
    expect(diag.status).toBe(200);
    expect(diag.json).toMatchObject({
      ok: true,
      version: "2.6.0",
      attachedTabs: [],
      extensionDiagnostics: [
        expect.objectContaining({
          instanceId: "instance-abc123",
          connected: true,
          diagnostics: expect.objectContaining({
            extensionVersion: "2.7.0",
            reconnectCount: 1,
          }),
        }),
      ],
    });
  });

  it("returns 504 TIMEOUT when nativeWait reports matched: false", async () => {
    const daemon = await startTestDaemon();
    const ext = await connectMockExtension({
      port: daemon.port,
      waitMatched: false,
    });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };
    await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "w1" },
    });
    const created = (
      await httpRequest(daemon.port, {
        method: "POST",
        path: "/api/v1/sessions/w1/tabs",
        headers: auth,
        body: { url: "https://example.com" },
      })
    ).json as { tab: { id: number } };

    const waitRes = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${created.tab.id}/wait`,
      headers: auth,
      body: { selector: "#never", timeoutMs: 200 },
    });
    expect(waitRes.status).toBe(504);
    expect(waitRes.json).toMatchObject({ error: { code: "TIMEOUT" } });
  });

  it("keeps daemon alive with noIdleExit: true and refreshes idle exit on HTTP requests", async () => {
    const persistent = await startTestDaemon({
      idleExitMs: 80,
      noIdleExit: true,
    });
    await new Promise((r) => setTimeout(r, 200));
    const health = await httpRequest(persistent.port, {
      path: "/api/v1/health",
    });
    expect(health.status).toBe(200);
  });

  it("hides cursor by default and supports BROWSERMCP_SHOW_CURSOR=1, BROWSERMCP_HIDE_CURSOR=1, and runWithCursorVisibility", async () => {
    expect(isCursorHidden({})).toBe(true);
    expect(isCursorHidden({ BROWSERMCP_SHOW_CURSOR: "1" })).toBe(false);
    expect(isCursorHidden({ BROWSERMCP_HIDE_CURSOR: "1" })).toBe(true);
    expect(
      isCursorHidden({
        BROWSERMCP_SHOW_CURSOR: "1",
        BROWSERMCP_HIDE_CURSOR: "true",
      }),
    ).toBe(true);
    await runWithCursorVisibility(false, async () => {
      expect(isCursorHidden({ BROWSERMCP_SHOW_CURSOR: "1" })).toBe(true);
    });
    await runWithCursorVisibility(true, async () => {
      expect(isCursorHidden({ BROWSERMCP_HIDE_CURSOR: "1" })).toBe(false);
    });
  });

  it("supports CLI daemon start (--no-idle-exit), daemon token [--rotate], and BROWSERMCP_PORT", async () => {
    const port = await freePort();
    const stubDaemon = inject("stubDaemon");
    const daemonCommand = [
      process.execPath,
      stubDaemon,
      "--test-version=2.6.0",
    ];

    const tok1 = await executeCli(["daemon", "token", "--json"], {
      home,
      env: {},
    });
    expect(tok1.exitCode).toBe(0);
    const parsed1 = JSON.parse(tok1.stdout) as { ok: boolean; token: string };
    expect(parsed1.ok).toBe(true);
    expect(parsed1.token).toMatch(/^[0-9a-f]{64}$/);

    const tok2 = await executeCli(["daemon", "token", "--rotate", "--json"], {
      home,
      env: {},
    });
    expect(tok2.exitCode).toBe(0);
    const parsed2 = JSON.parse(tok2.stdout) as {
      ok: boolean;
      rotated: boolean;
      token: string;
    };
    expect(parsed2.rotated).toBe(true);
    expect(parsed2.token).not.toBe(parsed1.token);

    // Start via BROWSERMCP_PORT + --no-idle-exit
    const started = await executeCli(
      ["daemon", "start", "--no-idle-exit", "--json"],
      {
        home,
        version: "2.6.0",
        env: { BROWSERMCP_PORT: String(port) },
        daemonCommand,
      },
    );
    expect(started.exitCode).toBe(0);
    const startJson = JSON.parse(started.stdout) as {
      ok: boolean;
      noIdleExit: boolean;
      started: { port: number; pid: number };
    };
    expect(startJson.ok).toBe(true);
    expect(startJson.noIdleExit).toBe(true);
    expect(startJson.started.port).toBe(port);
    pids.add(startJson.started.pid);

    // Verify Open API responds with rotated token on that started daemon (noWait avoids cold-start grace wait with no extension)
    const instancesRes = await httpRequest(port, {
      path: "/api/v1/instances?noWait=1",
      headers: { Authorization: `Bearer ${parsed2.token}` },
    });
    expect(instancesRes.status).toBe(200);

    // Stop cleanly
    const stopped = await executeCli(["daemon", "stop", "--json"], {
      home,
      version: "2.6.0",
      env: { BROWSERMCP_PORT: String(port) },
    });
    expect(stopped.exitCode).toBe(0);
  });

  it("blocks nativeCloseTab at the daemon layer after an AI tab is dragged out of its group", async () => {
    const daemon = await startTestDaemon();
    const ext = await connectMockExtension({ port: daemon.port });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };
    await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "drag-test" },
    });
    const created = (
      await httpRequest(daemon.port, {
        method: "POST",
        path: "/api/v1/sessions/drag-test/tabs",
        headers: auth,
        body: { url: "https://example.com/item" },
      })
    ).json as { tab: { id: number } };
    const tabId = created.tab.id;

    // Simulate user dragging the AI tab out of the session group (state drops origin)
    ext.dragTabOutOfGroup(tabId);
    await new Promise((r) => setTimeout(r, 40));

    const closeRes = await httpRequest(daemon.port, {
      method: "DELETE",
      path: `/api/v1/tabs/${tabId}`,
      headers: auth,
    });
    expect(closeRes.status).toBe(403);
    expect(closeRes.json).toMatchObject({
      error: { code: "USER_TAB_PROTECTED" },
    });
    expect(ext.receivedMethods).not.toContain("nativeCloseTab");
  });

  it("rejects invalid urlRegex and enforces extension-aligned maxBodyBytes (5MB) and pollMs (2000ms) bounds", async () => {
    const daemon = await startTestDaemon();
    const ext = await connectMockExtension({ port: daemon.port });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };
    await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "val-test" },
    });
    const created = (
      await httpRequest(daemon.port, {
        method: "POST",
        path: "/api/v1/sessions/val-test/tabs",
        headers: auth,
        body: { url: "https://example.com" },
      })
    ).json as { tab: { id: number } };
    const tabId = created.tab.id;

    const badRegex = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${tabId}/wait`,
      headers: auth,
      body: { urlRegex: "[" },
    });
    expect(badRegex.status).toBe(400);
    expect(badRegex.json).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });

    const overPoll = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${tabId}/wait`,
      headers: auth,
      body: { urlIncludes: "example", pollMs: 2500 },
    });
    expect(overPoll.status).toBe(400);
    expect(overPoll.json).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });

    const overBody = await httpRequest(daemon.port, {
      method: "POST",
      path: `/api/v1/tabs/${tabId}/network/arm`,
      headers: auth,
      body: {
        urlPatterns: ["api.example.com"],
        maxBodyBytes: 5 * 1024 * 1024 + 1,
      },
    });
    expect(overBody.status).toBe(400);
    expect(overBody.json).toMatchObject({
      error: { code: "VALIDATION_ERROR" },
    });

    // Ensure invalid requests never reached the extension
    expect(ext.receivedMethods).not.toContain("nativeWait");
    expect(ext.receivedMethods).not.toContain("nativeNetArm");
  });

  it("supports GET/PUT/DELETE /api/v1/instances/default and inherits global default on POST /api/v1/sessions", async () => {
    const daemon = await startTestDaemon({ reconnectGraceMs: 200 });
    const extA = await connectMockExtension({
      port: daemon.port,
      instanceId: "instance-one001",
      label: "First Chrome",
    });
    const extB = await connectMockExtension({
      port: daemon.port,
      instanceId: "instance-two002",
      label: "Second Chrome",
    });
    extensions.push(extA, extB);
    await new Promise((r) => setTimeout(r, 60));

    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };

    // Set global default to First Chrome
    const putRes = await httpRequest(daemon.port, {
      method: "PUT",
      path: "/api/v1/instances/default",
      headers: auth,
      body: { instanceId: "First Chrome" },
    });
    expect(putRes.status).toBe(200);
    expect(putRes.json).toMatchObject({
      defaultInstance: {
        instanceId: "instance-one001",
        browserName: "First Chrome",
        online: true,
        updatedBy: "api",
      },
      resolvedDefault: {
        instanceId: "instance-one001",
        source: "default",
      },
    });

    // GET /api/v1/instances/default and /api/v1/health reflect the persisted default
    const getRes = await httpRequest(daemon.port, {
      path: "/api/v1/instances/default?noWait=1",
      headers: auth,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.json).toMatchObject({
      defaultInstance: { instanceId: "instance-one001", online: true },
    });
    const health = await httpRequest(daemon.port, { path: "/api/v1/health" });
    expect(health.status).toBe(200);
    expect(health.json).toMatchObject({
      defaultInstance: { instanceId: "instance-one001", online: true },
      resolvedDefault: { instanceId: "instance-one001", source: "default" },
    });

    // POST /api/v1/sessions without instanceId inherits First Chrome
    const sess1 = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "s-def" },
    });
    expect(sess1.status).toBe(201);
    expect(sess1.json).toMatchObject({
      session: {
        id: "s-def",
        instanceId: "instance-one001",
        instanceLabel: "First Chrome",
        instanceSource: "default",
      },
    });

    // Disconnect default -> new session falls back to Second Chrome with offlineDefaultInstanceId
    extA.close();
    await new Promise((r) => setTimeout(r, 80));
    const sess2 = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/sessions",
      headers: auth,
      body: { id: "s-fb" },
    });
    expect(sess2.status).toBe(201);
    expect(sess2.json).toMatchObject({
      session: {
        id: "s-fb",
        instanceId: "instance-two002",
        instanceSource: "fallback",
      },
      resolvedInstance: {
        instanceId: "instance-two002",
        source: "fallback",
        offlineDefaultInstanceId: "instance-one001",
      },
    });

    // DELETE clears the global default
    const delRes = await httpRequest(daemon.port, {
      method: "DELETE",
      path: "/api/v1/instances/default",
      headers: auth,
    });
    expect(delRes.status).toBe(200);
    expect(delRes.json).toMatchObject({
      defaultInstance: { instanceId: null },
    });
  });

  it("waits for debounced extension state on nativeCreateTab and nativeCloseTab so tabClosed() never misreports new tabs as closed", async () => {
    const daemon = await startTestDaemon({ reconnectGraceMs: 200 });
    const ext = await connectMockExtension({
      port: daemon.port,
      instanceId: "instance-debounce1",
      label: "Debounced Chrome",
      stateDelayMs: 120,
    });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const createStart = Date.now();
    const created = await daemon.backend.nativeCreateTab({
      url: "https://example.com/fresh",
      session: { id: "task-debounce", name: "task-debounce" },
    });
    expect(Date.now() - createStart).toBeGreaterThanOrEqual(80);
    expect(daemon.backend.tabClosed(created.tab.tabId)).toBe(false);
    expect(
      daemon.backend.tabs().some((t) => t.tabId === created.tab.tabId),
    ).toBe(true);

    const closeStart = Date.now();
    const closed = await daemon.backend.nativeCloseTab(created.tab.tabId);
    expect(closed.closed).toBe(true);
    expect(Date.now() - closeStart).toBeGreaterThanOrEqual(80);
    expect(daemon.backend.tabClosed(created.tab.tabId)).toBe(true);
    expect(
      daemon.backend.tabs().some((t) => t.tabId === created.tab.tabId),
    ).toBe(false);
  });

  it("returns 404 INSTANCE_NOT_FOUND for unknown default instance, sets Content-Length, and syncs OpenAPI spec fields", async () => {
    const daemon = await startTestDaemon({ reconnectGraceMs: 50 });
    const token = daemon.tokenStore.activeInfo.token;
    const base = `http://127.0.0.1:${daemon.port}`;

    const putRes = await fetch(`${base}/api/v1/instances/default`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ instanceId: "nonexistent-browser" }),
    });
    expect(putRes.status).toBe(404);
    expect(putRes.headers.get("content-length")).toBeTruthy();
    const putBody = (await putRes.json()) as {
      error: { code: string; message: string };
    };
    expect(putBody.error.code).toBe("INSTANCE_NOT_FOUND");

    const specRes = await fetch(`${base}/api/v1/openapi.json`);
    expect(specRes.status).toBe(200);
    expect(specRes.headers.get("content-length")).toBeTruthy();
    const spec = (await specRes.json()) as {
      components: {
        schemas: Record<string, { properties?: Record<string, unknown> }>;
      };
      paths: Record<
        string,
        Record<
          string,
          {
            requestBody?: {
              content: {
                "application/json": {
                  schema: { properties?: Record<string, unknown> };
                };
              };
            };
            responses?: Record<string, unknown>;
          }
        >
      >;
    };
    const healthProps =
      spec.components.schemas.HealthResponse?.properties ?? {};
    expect(healthProps).toHaveProperty("defaultInstance");
    expect(healthProps).toHaveProperty("resolvedDefault");
    const waitPath = spec.paths["/api/v1/tabs/{tabId}/wait"]?.post;
    const waitReqProps =
      waitPath?.requestBody?.content["application/json"].schema.properties ??
      {};
    expect(waitReqProps).toHaveProperty("world");
    expect(waitReqProps).toHaveProperty("domQuiet");
    expect(waitPath?.responses).toHaveProperty("405");
    expect(waitPath?.responses).toHaveProperty("413");
    expect(waitPath?.responses).toHaveProperty("502");
    expect(spec.paths).toHaveProperty("/api/v1/windows");
    expect(spec.paths).toHaveProperty("/api/v1/groups");
  });

  it("exposes /api/v1/windows and /api/v1/groups native endpoints and enforces USER_WINDOW_PROTECTED", async () => {
    const daemon = await startTestDaemon();
    const ext = await connectMockExtension({
      port: daemon.port,
      initialTabs: [
        {
          tabId: 10,
          url: "https://user.example",
          title: "User",
          origin: "user",
        },
      ],
    });
    extensions.push(ext);
    await new Promise((r) => setTimeout(r, 40));

    const auth = {
      Authorization: `Bearer ${daemon.tokenStore.activeInfo.token}`,
    };

    const listRes = await httpRequest(daemon.port, {
      path: "/api/v1/windows",
      headers: auth,
    });
    expect(listRes.status).toBe(200);
    expect(listRes.json).toMatchObject({
      windows: [expect.objectContaining({ windowId: 1, aiOwned: false })],
    });

    // Closing user window 1 returns 403 USER_WINDOW_PROTECTED
    const forbidClose = await httpRequest(daemon.port, {
      method: "DELETE",
      path: "/api/v1/windows/1",
      headers: auth,
    });
    expect(forbidClose.status).toBe(403);
    expect(forbidClose.json).toMatchObject({
      error: { code: "USER_WINDOW_PROTECTED" },
    });

    // Create a dedicated unfocused worker window
    const created = await httpRequest(daemon.port, {
      method: "POST",
      path: "/api/v1/windows",
      headers: auth,
      body: {
        url: "https://worker.example",
        focused: false,
        sessionId: "api-win-s1",
        groupTitle: "api-win-s1",
      },
    });
    expect(created.status).toBe(201);
    const createdBody = created.json as {
      window: { windowId: number; focused: boolean };
    };
    expect(createdBody.window.focused).toBe(false);

    // Update window and list/update groups
    const patchedWin = await httpRequest(daemon.port, {
      method: "PATCH",
      path: `/api/v1/windows/${createdBody.window.windowId}`,
      headers: auth,
      body: { width: 1440 },
    });
    expect(patchedWin.status).toBe(200);
    expect(patchedWin.json).toMatchObject({
      window: { windowId: createdBody.window.windowId, width: 1440 },
    });

    const groupsRes = await httpRequest(daemon.port, {
      path: "/api/v1/groups",
      headers: auth,
    });
    expect(groupsRes.status).toBe(200);
    expect(groupsRes.json).toMatchObject({
      groups: [expect.objectContaining({ groupId: 10, title: "api-win-s1" })],
    });

    const patchGroup = await httpRequest(daemon.port, {
      method: "PATCH",
      path: "/api/v1/groups/10",
      headers: auth,
      body: { collapsed: true },
    });
    expect(patchGroup.status).toBe(200);
    expect(patchGroup.json).toMatchObject({
      group: { groupId: 10, collapsed: true },
    });

    // Close AI-only worker window
    const delWin = await httpRequest(daemon.port, {
      method: "DELETE",
      path: `/api/v1/windows/${createdBody.window.windowId}`,
      headers: auth,
    });
    expect(delWin.status).toBe(200);
    expect(delWin.json).toMatchObject({ ok: true, closed: true });
  });
});
