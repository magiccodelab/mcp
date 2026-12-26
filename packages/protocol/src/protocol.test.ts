import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BG_PROTECT_CAPABILITY,
  CANCEL_CAPABILITY,
  DEFAULT_AUTO_DETACH_IDLE_MS,
  DEFAULT_CLEANUP_ACTION,
  DEFAULT_IDLE_TIMEOUT_MINUTES,
  DEFAULT_INSTANCE_CAPABILITY,
  DIAGNOSTICS_CAPABILITY,
  LEGACY_PORT,
  MAX_BROWSERS,
  MAX_BROWSERS_LIMIT,
  MIN_BROWSERS,
  NATIVE_CAPTURE_CAPABILITY,
  NATIVE_TAB_OPS_CAPABILITY,
  NATIVE_TAB_OPS_METHODS,
  NO_EXTENSION_MESSAGE,
  RECONNECTING_MESSAGE,
  RELAY_APP_HEARTBEAT_INTERVAL_MS,
  RELAY_APP_SILENCE_TIMEOUT_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PING_INTERVAL_MS,
  RELAY_PING_TIMEOUT_MS,
  RELAY_PORTS,
  RELAY_PROTOCOL_VERSION,
  RELAY_RECONNECT_GRACE_MS,
  STRUCTURED_ERRORS_CAPABILITY,
  WINDOW_OPS_CAPABILITY,
  WINDOW_OPS_METHODS,
  createBrowserId,
  createInstanceId,
  createPairingNonce,
  isDefaultInstanceState,
  isDefaultInstanceSyncMessage,
  isNativeCaptureFallbackReason,
  isRelayCancelMessage,
  isRelayPingMessage,
  isRelayPongMessage,
  isSetDefaultInstanceMessage,
  isValidBrowserId,
  isValidInstanceId,
  isValidRelayPort,
  isWithinRelayMessageLimit,
  pairingCode,
  pairingCommitment,
  pairingPayload,
  resolveMaxBrowsers,
  type DaemonToExtension,
  type DefaultInstanceState,
  type DefaultInstanceSyncMessage,
  type ExposedTabGroup,
  type ExposedWindow,
  type ExtensionDiagnostics,
  type ExtensionRequest,
  type ExtensionRequestMap,
  type ExtensionToDaemon,
  type NativeCaptureVisibleTabResult,
  type NativeQueryParams,
  type NativeQueryResult,
  type NativeTabGroupInfo,
  type NativeWindowInfo,
  type ProtectTabResult,
  type RelayCancelMessage,
  type RelayCapability,
  type ReleaseTabDebuggerResult,
  type SetDefaultInstanceMessage,
  type WelcomeMessage,
} from "./index.ts";

describe("@browsermcp/protocol constants", () => {
  it("keeps protocol v2 and restores multi-port fallback with 9010 first", () => {
    assert.equal(RELAY_PROTOCOL_VERSION, 2);
    assert.deepEqual(RELAY_PORTS, [9010, 9011, 9012]);
    assert.equal(RELAY_PORTS.includes(LEGACY_PORT as never), false);
    assert.equal(isValidRelayPort(9010), true);
    assert.equal(isValidRelayPort(9009), false);
    assert.equal(isValidRelayPort(80), false);
    assert.equal(MAX_BROWSERS, 16);
    assert.equal(MIN_BROWSERS, 1);
    assert.equal(MAX_BROWSERS_LIMIT, 64);
    assert.equal(resolveMaxBrowsers({}), 16);
    assert.equal(resolveMaxBrowsers({ BROWSERMCP_MAX_BROWSERS: "32" }), 32);
    assert.equal(resolveMaxBrowsers({ BROWSERMCP_MAX_BROWSERS: "0" }), 1);
    assert.equal(resolveMaxBrowsers({ BROWSERMCP_MAX_BROWSERS: "999" }), 64);
    assert.equal(resolveMaxBrowsers({ BROWSERMCP_MAX_BROWSERS: "abc" }), 16);
  });

  it("exports keepalive, self-healing, and reconnecting constants", () => {
    assert.equal(RELAY_APP_HEARTBEAT_INTERVAL_MS, 20_000);
    assert.equal(RELAY_APP_SILENCE_TIMEOUT_MS, 60_000);
    assert.equal(RELAY_CONNECT_TIMEOUT_MS, 10_000);
    assert.equal(RELAY_RECONNECT_GRACE_MS, 15_000);
    assert.equal(RELAY_MAX_MESSAGE_BYTES, 32 * 1024 * 1024);
    assert.equal(DEFAULT_AUTO_DETACH_IDLE_MS, 25_000);
    assert.equal(RELAY_PING_INTERVAL_MS, 20_000);
    assert.equal(RELAY_PING_TIMEOUT_MS, 10_000);
    assert.equal(DEFAULT_CLEANUP_ACTION, "close-ai-tabs");
    assert.equal(DEFAULT_IDLE_TIMEOUT_MINUTES, 30);
    assert.match(NO_EXTENSION_MESSAGE, /No browser is connected/);
    assert.match(RECONNECTING_MESSAGE, /reconnecting/i);
  });

  it("exports existing and new capability flags", () => {
    const capabilities: RelayCapability[] = [
      NATIVE_TAB_OPS_CAPABILITY,
      NATIVE_CAPTURE_CAPABILITY,
      DIAGNOSTICS_CAPABILITY,
      BG_PROTECT_CAPABILITY,
      DEFAULT_INSTANCE_CAPABILITY,
      WINDOW_OPS_CAPABILITY,
      CANCEL_CAPABILITY,
      STRUCTURED_ERRORS_CAPABILITY,
    ];
    assert.deepEqual(capabilities, [
      "nativeTabOps",
      "nativeCapture",
      "diagnostics",
      "bgProtect",
      "defaultInstance",
      "windowOps",
      "cancel",
      "structuredErrors",
    ]);
    assert.deepEqual(
      [...WINDOW_OPS_METHODS],
      [
        "nativeListWindows",
        "nativeCreateWindow",
        "nativeCloseWindow",
        "nativeUpdateWindow",
        "nativeListGroups",
        "nativeUpdateGroup",
      ],
    );
  });

  it("preserves all 13 native tab ops methods and adds nativeCaptureVisibleTab", () => {
    const expected = [
      "nativeListTabs",
      "nativeGetTab",
      "nativeCreateTab",
      "nativeNavigateTab",
      "nativeReloadTab",
      "nativeActivateTab",
      "nativeCloseTab",
      "nativeExecuteScript",
      "nativeInteract",
      "nativeWait",
      "nativeNetArm",
      "nativeNetRead",
      "nativeNetClear",
      "nativeCaptureVisibleTab",
    ];
    assert.deepEqual([...NATIVE_TAB_OPS_METHODS], expected);
  });
});

describe("@browsermcp/protocol frames & guards", () => {
  it("supports bidirectional application-level ping/pong frames with optional id and ts", () => {
    const extPing: ExtensionToDaemon = { type: "ping", ts: 1_700_000_000_000 };
    const extPong: ExtensionToDaemon = { type: "pong", id: 7, ts: 123 };
    const daemonPing: DaemonToExtension = { type: "ping", id: 7, ts: 120 };
    const daemonPong: DaemonToExtension = {
      type: "pong",
      ts: 1_700_000_000_010,
    };

    assert.equal(isRelayPingMessage(extPing), true);
    assert.equal(isRelayPingMessage(daemonPing), true);
    assert.equal(isRelayPongMessage(extPong), true);
    assert.equal(isRelayPongMessage(daemonPong), true);
    assert.equal(isRelayPingMessage({ type: "ping" }), true);
    assert.equal(isRelayPongMessage({ type: "pong" }), true);
    assert.equal(isRelayPingMessage({ type: "ping", ts: "bad" }), false);
    assert.equal(isRelayPongMessage({ type: "pong", id: "bad" }), false);
    assert.equal(isRelayPingMessage(null), false);
  });

  it("validates set_default_instance, default_instance sync, and welcome defaultInstance state", () => {
    const setMsg: SetDefaultInstanceMessage = {
      type: "set_default_instance",
      instanceId: "instance-abc123",
    };
    const clearMsg: ExtensionToDaemon = {
      type: "set_default_instance",
      instanceId: null,
    };
    assert.equal(isSetDefaultInstanceMessage(setMsg), true);
    assert.equal(isSetDefaultInstanceMessage(clearMsg), true);
    assert.equal(
      isSetDefaultInstanceMessage({ type: "set_default_instance" }),
      false,
    );
    assert.equal(
      isSetDefaultInstanceMessage({
        type: "set_default_instance",
        instanceId: 123,
      }),
      false,
    );
    assert.equal(
      isSetDefaultInstanceMessage({ type: "ping", instanceId: null }),
      false,
    );
    assert.equal(isSetDefaultInstanceMessage(null), false);

    const state: DefaultInstanceState = {
      defaultInstanceId: "instance-abc123",
      defaultBrowserName: "Work Chrome",
      defaultOnline: true,
      updatedAt: 1_700_000_000_000,
      connectedInstances: [
        {
          instanceId: "instance-abc123",
          browserId: "b1",
          name: "Work Chrome",
          isDefault: true,
        },
        {
          instanceId: "instance-def456",
          name: "Personal",
          isDefault: false,
        },
      ],
    };
    const syncMsg: DefaultInstanceSyncMessage = {
      type: "default_instance",
      ...state,
    };
    const daemonSync: DaemonToExtension = syncMsg;
    const minimalSync: DaemonToExtension = {
      type: "default_instance",
      defaultInstanceId: null,
    };
    const welcomeWithDefault: WelcomeMessage = {
      type: "welcome",
      protocol: RELAY_PROTOCOL_VERSION,
      daemonVersion: "2.7.0",
      capabilities: [DEFAULT_INSTANCE_CAPABILITY],
      publicKey: "pub",
      pairingCommitment: "commit",
      signature: "sig",
      defaultInstance: state,
    };
    const welcomeWithoutDefault: DaemonToExtension = {
      type: "welcome",
      protocol: RELAY_PROTOCOL_VERSION,
      daemonVersion: "2.7.0",
      capabilities: [],
      publicKey: "pub",
      pairingCommitment: "commit",
      signature: "sig",
    };

    assert.equal(isDefaultInstanceState(state), true);
    assert.equal(isDefaultInstanceSyncMessage(daemonSync), true);
    assert.equal(isDefaultInstanceSyncMessage(minimalSync), true);
    assert.equal(welcomeWithDefault.defaultInstance?.defaultOnline, true);
    assert.equal(welcomeWithoutDefault.type, "welcome");

    assert.equal(
      isDefaultInstanceSyncMessage({ type: "default_instance" }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "default_instance",
        defaultInstanceId: 42,
      }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "default_instance",
        defaultInstanceId: null,
        defaultBrowserName: 123,
      }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "default_instance",
        defaultInstanceId: null,
        defaultOnline: "true",
      }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "default_instance",
        defaultInstanceId: null,
        updatedAt: Number.NaN,
      }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "default_instance",
        defaultInstanceId: null,
        connectedInstances: "invalid",
      }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "default_instance",
        defaultInstanceId: null,
        connectedInstances: [{ instanceId: "instance-abc123" }],
      }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "default_instance",
        defaultInstanceId: null,
        connectedInstances: [
          { instanceId: "instance-abc123", name: 123, isDefault: true },
        ],
      }),
      false,
    );
    assert.equal(
      isDefaultInstanceSyncMessage({
        type: "welcome",
        defaultInstanceId: null,
      }),
      false,
    );
    assert.equal(isDefaultInstanceSyncMessage(null), false);
  });

  it("validates fallback reasons and message size bounds", () => {
    for (const reason of [
      "tab-not-active",
      "window-not-visible",
      "rate-limited",
      "unsupported",
      "error",
    ] as const) {
      assert.equal(isNativeCaptureFallbackReason(reason), true);
    }
    assert.equal(isNativeCaptureFallbackReason("other"), false);
    assert.equal(isWithinRelayMessageLimit(0), true);
    assert.equal(isWithinRelayMessageLimit(RELAY_MAX_MESSAGE_BYTES), true);
    assert.equal(isWithinRelayMessageLimit(RELAY_MAX_MESSAGE_BYTES + 1), false);
    assert.equal(isWithinRelayMessageLimit(-1), false);
  });

  it("typechecks new extension RPC contracts and enhanced nativeWait options", () => {
    const captureReq: ExtensionRequest = {
      method: "nativeCaptureVisibleTab",
      params: { tabId: 1, format: "png" },
    };
    const captureOk: NativeCaptureVisibleTabResult = {
      ok: true,
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
      dpr: 1.5,
      width: 1200,
      height: 800,
    };
    const captureFallback: NativeCaptureVisibleTabResult = {
      ok: false,
      fallbackReason: "tab-not-active",
      message: "Tab is in the background",
    };
    const releaseReq: ExtensionRequest = {
      method: "releaseTabDebugger",
      params: { tabId: 1, reason: "idle-auto-detach" },
    };
    const releaseRes: ReleaseTabDebuggerResult = { tabId: 1, detached: true };
    const protectReq: ExtensionRequest = {
      method: "protectTab",
      params: { tabId: 1, autoDiscardable: false },
    };
    const protectRes: ProtectTabResult = {
      tabId: 1,
      autoDiscardable: false,
      discarded: false,
      frozen: false,
      active: false,
      windowState: "normal",
    };
    const diagReq: ExtensionRequest = {
      method: "getDiagnostics",
      params: { maxEvents: 50 },
    };
    const diagRes: ExtensionDiagnostics = {
      extensionVersion: "2.3.0",
      protocolVersion: RELAY_PROTOCOL_VERSION,
      instanceId: "instance-abc123",
      swStartedAt: 1000,
      wsConnectedAt: 1200,
      reconnectCount: 1,
      lastDisconnectReason: null,
      attachedTabIds: [1],
      recentEvents: [{ ts: 1200, type: "connected", level: "info" }],
    };
    const waitParams: ExtensionRequestMap["nativeWait"]["params"] = {
      tabId: 1,
      world: "ISOLATED",
      domQuiet: { quietMs: 150, selector: "main", sinceEpoch: 2 },
    };
    const execParams: ExtensionRequestMap["nativeExecuteScript"]["params"] = {
      tabId: 1,
      code: "() => document.title",
      world: "ISOLATED",
    };
    const queryParams: NativeQueryParams = {
      selector: "#app",
      includeHtml: true,
      outerHtml: true,
      noTruncate: true,
    };
    const queryResult: NativeQueryResult = {
      found: true,
      count: 1,
      tag: "div",
      text: "hello",
      visible: true,
      rect: { x: 0, y: 0, width: 100, height: 40 },
      html: '<div id="app">hello</div>',
      truncated: false,
      totalLength: 25,
    };

    assert.equal(captureReq.method, "nativeCaptureVisibleTab");
    assert.equal(captureOk.ok, true);
    assert.equal(captureFallback.ok, false);
    assert.equal(releaseReq.method, "releaseTabDebugger");
    assert.equal(releaseRes.detached, true);
    assert.equal(protectReq.method, "protectTab");
    assert.equal(protectRes.windowState, "normal");
    assert.equal(diagReq.method, "getDiagnostics");
    assert.equal(diagRes.attachedTabIds.length, 1);
    assert.equal(waitParams.world, "ISOLATED");
    assert.equal(execParams.world, "ISOLATED");
    assert.equal(queryParams.outerHtml, true);
    assert.equal(queryParams.noTruncate, true);
    assert.equal(queryResult.truncated, false);
    assert.equal(queryResult.totalLength, 25);

    const win: ExposedWindow = {
      windowId: 10,
      focused: false,
      state: "normal",
      incognito: false,
      tabCount: 2,
      aiOwned: true,
    };
    const nativeWin: NativeWindowInfo = { ...win, activeTabId: 5, tabIds: [5] };
    const group: ExposedTabGroup = {
      groupId: 3,
      windowId: 10,
      title: "task-1",
      color: "blue",
      collapsed: false,
      sessionId: "task-1",
    };
    const nativeGroup: NativeTabGroupInfo = { ...group, tabIds: [5] };
    const createWinReq: ExtensionRequest = {
      method: "nativeCreateWindow",
      params: { url: "https://example.com", focused: false, state: "normal" },
    };
    const closeWinReq: ExtensionRequest = {
      method: "nativeCloseWindow",
      params: { windowId: 10, forceAiOnly: true },
    };
    const updateGroupReq: ExtensionRequest = {
      method: "nativeUpdateGroup",
      params: { groupId: 3, collapsed: true },
    };
    const cancelMsg: RelayCancelMessage = {
      type: "cancel",
      id: 42,
      reason: "timeout",
    };
    const daemonCancel: DaemonToExtension = cancelMsg;
    const structuredErrResp: ExtensionToDaemon = {
      type: "response",
      id: 42,
      error: "Tabs cannot be edited right now",
      errorCode: "TRANSIENT_CHROME_LOCK",
      retryable: true,
      retryAfterMs: 100,
    };
    assert.equal(nativeWin.windowId, 10);
    assert.equal(nativeGroup.tabIds.length, 1);
    assert.equal(createWinReq.method, "nativeCreateWindow");
    assert.equal(closeWinReq.method, "nativeCloseWindow");
    assert.equal(updateGroupReq.method, "nativeUpdateGroup");
    assert.equal(isRelayCancelMessage(daemonCancel), true);
    assert.equal(isRelayCancelMessage({ type: "cancel", id: "x" }), false);
    assert.equal(structuredErrResp.type, "response");
  });

  it("preserves instanceId, browserId, and pairing primitives", async () => {
    const instanceId = createInstanceId();
    const browserId = createBrowserId();
    assert.equal(isValidInstanceId(instanceId), true);
    assert.equal(isValidBrowserId(browserId), true);

    const extNonce = createPairingNonce();
    const daemonNonce = createPairingNonce();
    const commit = await pairingCommitment(daemonNonce);
    const payload = pairingPayload("challenge", 9010, commit);
    assert.match(payload, /^browsermcp-pair-v1:9010:challenge:/);
    const code = await pairingCode("pub", extNonce, daemonNonce);
    assert.match(code, /^\d{3} \d{3}$/);
  });
});
