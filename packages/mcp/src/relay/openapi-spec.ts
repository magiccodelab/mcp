/**
 * OpenAPI 3.1.0 specification generator for the Browser MCP Open API v1.
 * Served at `GET /api/v1/openapi.json` on the shared daemon port.
 */
export function buildOpenApiSpec(options: {
  version: string;
  port: number;
}): Record<string, unknown> {
  const { version, port } = options;

  const errorRef = { $ref: "#/components/schemas/ErrorResponse" };
  const jsonContent = (schema: Record<string, unknown>) => ({
    "application/json": { schema },
  });
  const errorResponses = {
    "400": {
      description: "Bad request or validation error",
      content: jsonContent(errorRef),
    },
    "401": {
      description: "Missing or invalid Bearer token",
      content: jsonContent(errorRef),
    },
    "403": {
      description:
        "Forbidden host, cross-origin request, or user-owned tab protection",
      content: jsonContent(errorRef),
    },
    "404": {
      description: "Resource not found",
      content: jsonContent(errorRef),
    },
    "405": {
      description: "Method not allowed",
      content: jsonContent(errorRef),
    },
    "413": {
      description: "Request body exceeds maximum size limit (16 MiB)",
      content: jsonContent(errorRef),
    },
    "501": {
      description: "Connected extension lacks nativeTabOps capability",
      content: jsonContent(errorRef),
    },
    "502": {
      description: "Extension returned an error while handling the request",
      content: jsonContent(errorRef),
    },
    "503": {
      description: "Extension disconnected, unpaired, or paused",
      content: jsonContent(errorRef),
    },
    "504": {
      description: "Operation timed out",
      content: jsonContent(errorRef),
    },
  };
  const bearerSecurity = [{ bearerAuth: [] }];
  const sessionIdParam = {
    name: "id",
    in: "path",
    required: true,
    schema: { type: "string" },
    description: "Task session ID (e.g. task-1 or custom session key)",
  };
  const tabIdParam = {
    name: "tabId",
    in: "path",
    required: true,
    schema: { type: "integer", minimum: 1 },
    description: "Daemon public tab ID",
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Browser MCP Local Open API",
      version,
      description:
        "Standard localhost RESTful API sharing the Browser MCP daemon and Chrome extension connection. Supports zero-debugger native extension operations (chrome.tabs / chrome.scripting / chrome.webNavigation) alongside optional debugger-mode command execution.",
    },
    servers: [
      {
        url: `http://127.0.0.1:${port}`,
        description: "Local Browser MCP daemon",
      },
    ],
    tags: [
      { name: "System", description: "Health check and API discovery" },
      {
        name: "Instances",
        description: "Connected Chrome browser profile instances",
      },
      {
        name: "Sessions",
        description: "Isolated task sessions and Chrome tab groups",
      },
      {
        name: "Tabs",
        description: "Zero-debugger native tab lifecycle and page operations",
      },
      {
        name: "Network",
        description: "Per-tab passive read-only network capture",
      },
      {
        name: "Commands",
        description:
          "Optional debugger-mode batch command compatibility endpoint",
      },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "Persistent API token from BROWSERMCP_API_TOKEN or ~/.browsermcp/api-token, or the active daemon token from ~/.browsermcp/daemon.json.",
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                details: {},
              },
            },
          },
        },
        InstanceInfo: {
          type: "object",
          required: [
            "instanceId",
            "name",
            "connected",
            "capabilities",
            "tabCount",
            "isDefault",
          ],
          properties: {
            instanceId: { type: "string" },
            id: { type: "string" },
            name: { type: "string" },
            label: { type: "string" },
            connected: { type: "boolean" },
            usable: { type: "boolean" },
            pairing: { type: "string", enum: ["paired", "pending"] },
            paused: { type: "boolean" },
            capabilities: { type: "array", items: { type: "string" } },
            tabCount: { type: "integer", minimum: 0 },
            isDefault: { type: "boolean" },
            isGlobalDefault: { type: "boolean" },
            lastFocusedAt: { type: "integer" },
            connectedAt: { type: "integer" },
          },
        },
        DefaultInstanceRecord: {
          type: "object",
          required: ["instanceId"],
          properties: {
            instanceId: { type: ["string", "null"] },
            browserName: { type: ["string", "null"] },
            online: { type: "boolean" },
            updatedAt: { type: "integer" },
            updatedBy: {
              type: "string",
              enum: ["extension", "cli", "mcp", "api"],
            },
          },
        },
        ResolvedDefaultBrowser: {
          type: "object",
          required: ["browserId", "source"],
          properties: {
            browserId: { type: "string" },
            instanceId: { type: "string" },
            name: { type: "string" },
            source: { type: "string", enum: ["default", "fallback"] },
            offlineDefaultInstanceId: { type: "string" },
          },
        },
        HealthResponse: {
          type: "object",
          required: [
            "ok",
            "product",
            "version",
            "protocol",
            "port",
            "pid",
            "uptimeMs",
            "connectedInstances",
            "activeSessions",
            "instances",
          ],
          properties: {
            ok: { type: "boolean", const: true },
            product: { type: "string", const: "browsermcp" },
            version: { type: "string" },
            protocol: { type: "integer" },
            port: { type: "integer" },
            pid: { type: "integer" },
            uptimeMs: { type: "integer", minimum: 0 },
            connectedInstances: { type: "integer", minimum: 0 },
            activeSessions: { type: "integer", minimum: 0 },
            defaultInstance: {
              $ref: "#/components/schemas/DefaultInstanceRecord",
            },
            resolvedDefault: {
              oneOf: [
                { $ref: "#/components/schemas/ResolvedDefaultBrowser" },
                { type: "null" },
              ],
            },
            instances: {
              type: "array",
              items: { $ref: "#/components/schemas/InstanceInfo" },
            },
          },
        },
        SessionSummary: {
          type: "object",
          required: [
            "id",
            "name",
            "kind",
            "mode",
            "persistent",
            "currentTabId",
            "tabs",
            "createdAt",
            "lastCallAt",
            "idleMs",
          ],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            kind: { type: "string", enum: ["mcp", "cli", "api"] },
            mode: { type: "string", enum: ["auto", "native", "debugger"] },
            persistent: { type: "boolean" },
            instanceId: { type: "string" },
            instanceLabel: { type: "string" },
            instanceSource: {
              type: "string",
              enum: ["explicit", "session", "default", "fallback"],
            },
            groupColor: { type: "string" },
            currentTabId: { type: ["integer", "null"] },
            tabs: {
              type: "array",
              items: {
                type: "object",
                required: ["tabId", "origin"],
                properties: {
                  tabId: { type: "integer" },
                  origin: { type: "string", enum: ["ai", "user"] },
                },
              },
            },
            createdAt: { type: "integer" },
            lastCallAt: { type: "integer" },
            idleMs: { type: "integer" },
          },
        },
        NativeTab: {
          type: "object",
          required: [
            "id",
            "tabId",
            "windowId",
            "url",
            "title",
            "active",
            "status",
            "groupId",
            "origin",
            "browser",
            "instanceId",
          ],
          properties: {
            id: { type: "integer" },
            tabId: { type: "integer" },
            windowId: { type: "integer" },
            url: { type: "string" },
            title: { type: "string" },
            active: { type: "boolean" },
            status: { type: "string" },
            groupId: { type: "integer" },
            origin: { type: "string", enum: ["ai", "user"] },
            sessionId: { type: "string" },
            browser: { type: "string" },
            instanceId: { type: "string" },
          },
        },
        NetCaptureConfig: {
          type: "object",
          required: ["urlPatterns"],
          properties: {
            urlPatterns: {
              type: "array",
              minItems: 1,
              items: { type: "string", minLength: 1 },
            },
            maxEntries: { type: "integer", minimum: 1, maximum: 500 },
            maxBodyBytes: { type: "integer", minimum: 1024, maximum: 5242880 },
            clearExisting: { type: "boolean" },
          },
        },
        CapturedNetworkEntry: {
          type: "object",
          required: [
            "index",
            "url",
            "method",
            "status",
            "contentType",
            "body",
            "truncated",
            "timestamp",
          ],
          properties: {
            index: { type: "integer" },
            url: { type: "string" },
            method: { type: "string" },
            status: { type: "integer" },
            contentType: { type: "string" },
            body: { type: "string" },
            truncated: { type: "boolean" },
            timestamp: { type: "integer" },
          },
        },
      },
    },
    paths: {
      "/api/v1/health": {
        get: {
          tags: ["System"],
          summary: "Daemon health and connected browser instance summary",
          responses: {
            "200": {
              description: "Daemon health status",
              content: jsonContent({
                $ref: "#/components/schemas/HealthResponse",
              }),
            },
          },
        },
      },
      "/api/v1/openapi.json": {
        get: {
          tags: ["System"],
          summary: "OpenAPI 3.1.0 specification document",
          responses: {
            "200": {
              description: "OpenAPI 3.1.0 JSON document",
              content: jsonContent({ type: "object" }),
            },
          },
        },
      },
      "/api/v1/diagnostics": {
        get: {
          tags: ["System"],
          summary:
            "Daemon and extension diagnostics (instances, attached tabs, and session ring-buffer logs)",
          security: bearerSecurity,
          parameters: [
            {
              name: "noWait",
              in: "query",
              required: false,
              schema: { type: "boolean", default: true },
            },
            {
              name: "browser",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
            {
              name: "maxEvents",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0 },
            },
          ],
          responses: {
            "200": {
              description: "Daemon and extension diagnostics payload",
              content: jsonContent({
                type: "object",
                properties: {
                  defaultInstance: {
                    $ref: "#/components/schemas/DefaultInstanceRecord",
                  },
                  resolvedDefault: {
                    oneOf: [
                      { $ref: "#/components/schemas/ResolvedDefaultBrowser" },
                      { type: "null" },
                    ],
                  },
                  instances: {
                    type: "array",
                    items: { $ref: "#/components/schemas/InstanceInfo" },
                  },
                },
              }),
            },
            "401": errorResponses["401"],
            "405": errorResponses["405"],
          },
        },
      },
      "/api/v1/instances/default": {
        get: {
          tags: ["Instances"],
          summary: "Get the persisted global unique default browser instance",
          security: bearerSecurity,
          responses: {
            "200": {
              description: "Global default instance state",
              content: jsonContent({
                type: "object",
                properties: {
                  defaultInstance: {
                    $ref: "#/components/schemas/DefaultInstanceRecord",
                  },
                  resolvedDefault: {
                    oneOf: [
                      { $ref: "#/components/schemas/ResolvedDefaultBrowser" },
                      { type: "null" },
                    ],
                  },
                  instances: {
                    type: "array",
                    items: { $ref: "#/components/schemas/InstanceInfo" },
                  },
                },
              }),
            },
            "401": errorResponses["401"],
            "405": errorResponses["405"],
          },
        },
        put: {
          tags: ["Instances"],
          summary:
            "Set (or clear with null) the global unique default browser instance and broadcast to extensions",
          security: bearerSecurity,
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              properties: {
                instanceId: { type: ["string", "null"] },
                instance: { type: ["string", "null"] },
              },
            }),
          },
          responses: {
            "200": {
              description: "Updated global default instance",
              content: jsonContent({
                type: "object",
                properties: {
                  defaultInstance: {
                    $ref: "#/components/schemas/DefaultInstanceRecord",
                  },
                  resolvedDefault: {
                    oneOf: [
                      { $ref: "#/components/schemas/ResolvedDefaultBrowser" },
                      { type: "null" },
                    ],
                  },
                  instances: {
                    type: "array",
                    items: { $ref: "#/components/schemas/InstanceInfo" },
                  },
                },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "405": errorResponses["405"],
            "413": errorResponses["413"],
          },
        },
        delete: {
          tags: ["Instances"],
          summary: "Clear the global unique default browser instance",
          security: bearerSecurity,
          responses: {
            "200": {
              description: "Cleared global default instance",
              content: jsonContent({
                type: "object",
                properties: {
                  defaultInstance: {
                    $ref: "#/components/schemas/DefaultInstanceRecord",
                  },
                  resolvedDefault: {
                    oneOf: [
                      { $ref: "#/components/schemas/ResolvedDefaultBrowser" },
                      { type: "null" },
                    ],
                  },
                  instances: {
                    type: "array",
                    items: { $ref: "#/components/schemas/InstanceInfo" },
                  },
                },
              }),
            },
            "401": errorResponses["401"],
            "405": errorResponses["405"],
          },
        },
      },
      "/api/v1/instances": {
        get: {
          tags: ["Instances"],
          summary: "List connected browser instances",
          security: bearerSecurity,
          responses: {
            "200": {
              description: "Connected instances",
              content: jsonContent({
                type: "object",
                required: ["instances"],
                properties: {
                  defaultInstance: {
                    $ref: "#/components/schemas/DefaultInstanceRecord",
                  },
                  resolvedDefault: {
                    oneOf: [
                      { $ref: "#/components/schemas/ResolvedDefaultBrowser" },
                      { type: "null" },
                    ],
                  },
                  instances: {
                    type: "array",
                    items: { $ref: "#/components/schemas/InstanceInfo" },
                  },
                },
              }),
            },
            "401": errorResponses["401"],
            "405": errorResponses["405"],
          },
        },
      },
      "/api/v1/sessions": {
        post: {
          tags: ["Sessions"],
          summary:
            "Create or reuse an isolated task session (defaults to zero-debugger native mode)",
          security: bearerSecurity,
          requestBody: {
            required: false,
            content: jsonContent({
              type: "object",
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                groupTitle: { type: "string" },
                groupColor: { type: "string" },
                clientName: { type: "string" },
                instanceId: { type: "string" },
                mode: {
                  type: "string",
                  enum: ["auto", "native", "debugger"],
                  default: "native",
                },
                capabilities: {
                  type: "array",
                  items: { type: "string", enum: ["cdp"] },
                },
              },
            }),
          },
          responses: {
            "201": {
              description: "Session created or reused",
              content: jsonContent({
                type: "object",
                required: ["session"],
                properties: {
                  session: { $ref: "#/components/schemas/SessionSummary" },
                },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
          },
        },
        get: {
          tags: ["Sessions"],
          summary: "List active task sessions",
          security: bearerSecurity,
          responses: {
            "200": {
              description: "Active sessions",
              content: jsonContent({
                type: "object",
                required: ["sessions"],
                properties: {
                  sessions: {
                    type: "array",
                    items: { $ref: "#/components/schemas/SessionSummary" },
                  },
                },
              }),
            },
            "401": errorResponses["401"],
          },
        },
      },
      "/api/v1/sessions/{id}": {
        get: {
          tags: ["Sessions"],
          summary: "Get task session details",
          security: bearerSecurity,
          parameters: [sessionIdParam],
          responses: {
            "200": {
              description: "Session details",
              content: jsonContent({
                type: "object",
                required: ["session"],
                properties: {
                  session: { $ref: "#/components/schemas/SessionSummary" },
                },
              }),
            },
            "401": errorResponses["401"],
            "404": errorResponses["404"],
          },
        },
        delete: {
          tags: ["Sessions"],
          summary:
            "Close a task session and safely clean up AI-opened tabs (never closes user tabs)",
          security: bearerSecurity,
          parameters: [sessionIdParam],
          responses: {
            "200": {
              description: "Session closed",
              content: jsonContent({
                type: "object",
                required: ["ok", "closed", "closedTabs", "ungroupedTabs"],
                properties: {
                  ok: { type: "boolean" },
                  closed: { type: "array", items: { type: "string" } },
                  closedTabs: { type: "integer" },
                  ungroupedTabs: { type: "integer" },
                  closedTabIds: { type: "array", items: { type: "integer" } },
                  ungroupedTabIds: {
                    type: "array",
                    items: { type: "integer" },
                  },
                },
              }),
            },
            "401": errorResponses["401"],
            "404": errorResponses["404"],
          },
        },
      },
      "/api/v1/sessions/{id}/tabs": {
        post: {
          tags: ["Tabs"],
          summary:
            "Create a background AI tab in the session's tab group without attaching chrome.debugger",
          security: bearerSecurity,
          parameters: [sessionIdParam],
          requestBody: {
            required: false,
            content: jsonContent({
              type: "object",
              properties: {
                url: { type: "string" },
                waitUntil: {
                  type: "string",
                  enum: ["none", "loading", "complete"],
                },
                timeoutMs: { type: "integer", minimum: 100, maximum: 180000 },
                instanceId: { type: "string" },
                windowId: { type: "integer", minimum: 1 },
                newWindow: { type: "boolean" },
                active: { type: "boolean", default: false },
                groupColor: { type: "string" },
                netCapture: { $ref: "#/components/schemas/NetCaptureConfig" },
              },
            }),
          },
          responses: {
            "201": {
              description: "Tab created",
              content: jsonContent({
                type: "object",
                required: ["tab", "redirectChain"],
                properties: {
                  tab: { $ref: "#/components/schemas/NativeTab" },
                  redirectChain: { type: "array", items: { type: "string" } },
                },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
            "504": errorResponses["504"],
          },
        },
      },
      "/api/v1/sessions/{id}/commands": {
        post: {
          tags: ["Commands"],
          summary:
            "Run debugger-mode batch commands (compatibility entry; supports showCursor toggle)",
          security: bearerSecurity,
          parameters: [sessionIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              required: ["commands"],
              properties: {
                commands: {
                  oneOf: [
                    { type: "string" },
                    { type: "array", items: { type: "string" } },
                    { type: "object" },
                  ],
                },
                bail: { type: "boolean", default: true },
                instanceId: { type: "string" },
                showCursor: { type: "boolean", default: false },
                allowDebugger: { type: "boolean", default: false },
              },
            }),
          },
          responses: {
            "200": {
              description: "Command batch execution result",
              content: jsonContent({ type: "object" }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "409": {
              description: "Session is in native mode without allowDebugger",
              content: jsonContent(errorRef),
            },
          },
        },
      },
      "/api/v1/windows": {
        get: {
          tags: ["Windows"],
          summary: "List normal browser windows via zero-debugger native API",
          security: bearerSecurity,
          parameters: [
            {
              name: "instanceId",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
            {
              name: "populateTabs",
              in: "query",
              required: false,
              schema: { type: "boolean" },
            },
          ],
          responses: {
            "200": {
              description: "Window list",
              content: jsonContent({
                type: "object",
                required: ["windows"],
                properties: {
                  windows: { type: "array", items: { type: "object" } },
                },
              }),
            },
            "401": errorResponses["401"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
        post: {
          tags: ["Windows"],
          summary:
            "Create a dedicated browser window (unfocused by default) without attaching chrome.debugger",
          security: bearerSecurity,
          requestBody: {
            required: false,
            content: jsonContent({
              type: "object",
              properties: {
                url: { type: "string" },
                instanceId: { type: "string" },
                focused: { type: "boolean", default: false },
                state: {
                  type: "string",
                  enum: ["normal", "minimized", "maximized"],
                },
                sessionId: { type: "string" },
                groupTitle: { type: "string" },
                groupColor: { type: "string" },
              },
            }),
          },
          responses: {
            "201": {
              description: "Window created",
              content: jsonContent({ type: "object" }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
      },
      "/api/v1/windows/{windowId}": {
        patch: {
          tags: ["Windows"],
          summary: "Update window focus, state, or bounds",
          security: bearerSecurity,
          parameters: [
            {
              name: "windowId",
              in: "path",
              required: true,
              schema: { type: "integer", minimum: 1 },
            },
          ],
          responses: {
            "200": {
              description: "Window updated",
              content: jsonContent({ type: "object" }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
          },
        },
        delete: {
          tags: ["Windows"],
          summary:
            "Close an AI-owned browser window (refuses windows with user-owned tabs by default)",
          security: bearerSecurity,
          parameters: [
            {
              name: "windowId",
              in: "path",
              required: true,
              schema: { type: "integer", minimum: 1 },
            },
          ],
          responses: {
            "200": {
              description: "Window closed",
              content: jsonContent({ type: "object" }),
            },
            "401": errorResponses["401"],
            "403": errorResponses["403"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
          },
        },
      },
      "/api/v1/groups": {
        get: {
          tags: ["Groups"],
          summary: "List Chrome tab groups across connected browser instances",
          security: bearerSecurity,
          responses: {
            "200": {
              description: "Tab groups list",
              content: jsonContent({ type: "object" }),
            },
            "401": errorResponses["401"],
            "501": errorResponses["501"],
          },
        },
      },
      "/api/v1/groups/{groupId}": {
        patch: {
          tags: ["Groups"],
          summary: "Update tab group title, color, or collapsed state",
          security: bearerSecurity,
          parameters: [
            {
              name: "groupId",
              in: "path",
              required: true,
              schema: { type: "integer", minimum: 1 },
            },
          ],
          responses: {
            "200": {
              description: "Tab group updated",
              content: jsonContent({ type: "object" }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
          },
        },
      },
      "/api/v1/tabs": {
        get: {
          tags: ["Tabs"],
          summary: "List tabs via zero-debugger native extension API",
          security: bearerSecurity,
          parameters: [
            {
              name: "sessionId",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
            {
              name: "instanceId",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "Tab list",
              content: jsonContent({
                type: "object",
                required: ["tabs"],
                properties: {
                  tabs: {
                    type: "array",
                    items: { $ref: "#/components/schemas/NativeTab" },
                  },
                },
              }),
            },
            "401": errorResponses["401"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
      },
      "/api/v1/tabs/{tabId}": {
        get: {
          tags: ["Tabs"],
          summary: "Get native tab metadata",
          security: bearerSecurity,
          parameters: [tabIdParam],
          responses: {
            "200": {
              description: "Tab metadata",
              content: jsonContent({
                type: "object",
                required: ["tab"],
                properties: { tab: { $ref: "#/components/schemas/NativeTab" } },
              }),
            },
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
        delete: {
          tags: ["Tabs"],
          summary:
            "Close an AI-opened tab (rejects user-owned tabs with 403 USER_TAB_PROTECTED)",
          security: bearerSecurity,
          parameters: [tabIdParam],
          responses: {
            "200": {
              description: "Tab closed",
              content: jsonContent({
                type: "object",
                required: ["ok", "closed", "tabId"],
                properties: {
                  ok: { type: "boolean" },
                  closed: { type: "boolean" },
                  tabId: { type: "integer" },
                },
              }),
            },
            "401": errorResponses["401"],
            "403": errorResponses["403"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/navigate": {
        post: {
          tags: ["Tabs"],
          summary:
            "Navigate a tab without chrome.debugger, tracking redirects and optional network capture",
          security: bearerSecurity,
          parameters: [tabIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              required: ["url"],
              properties: {
                url: { type: "string", minLength: 1 },
                waitUntil: {
                  type: "string",
                  enum: ["none", "loading", "complete"],
                },
                timeoutMs: { type: "integer", minimum: 100, maximum: 180000 },
                netCapture: { $ref: "#/components/schemas/NetCaptureConfig" },
              },
            }),
          },
          responses: {
            "200": {
              description: "Navigation complete",
              content: jsonContent({
                type: "object",
                required: ["tab", "redirectChain"],
                properties: {
                  tab: { $ref: "#/components/schemas/NativeTab" },
                  redirectChain: { type: "array", items: { type: "string" } },
                },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
            "504": errorResponses["504"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/reload": {
        post: {
          tags: ["Tabs"],
          summary: "Reload a tab without chrome.debugger",
          security: bearerSecurity,
          parameters: [tabIdParam],
          requestBody: {
            required: false,
            content: jsonContent({
              type: "object",
              properties: {
                bypassCache: { type: "boolean" },
                waitUntil: {
                  type: "string",
                  enum: ["none", "loading", "complete"],
                },
                timeoutMs: { type: "integer", minimum: 100, maximum: 180000 },
                netCapture: { $ref: "#/components/schemas/NetCaptureConfig" },
              },
            }),
          },
          responses: {
            "200": {
              description: "Tab reloaded",
              content: jsonContent({
                type: "object",
                required: ["tab", "redirectChain"],
                properties: {
                  tab: { $ref: "#/components/schemas/NativeTab" },
                  redirectChain: { type: "array", items: { type: "string" } },
                },
              }),
            },
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
            "504": errorResponses["504"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/activate": {
        post: {
          tags: ["Tabs"],
          summary:
            "Bring a tab to front (e.g. for manual login or human verification)",
          security: bearerSecurity,
          parameters: [tabIdParam],
          requestBody: {
            required: false,
            content: jsonContent({
              type: "object",
              properties: {
                focusWindow: { type: "boolean", default: true },
              },
            }),
          },
          responses: {
            "200": {
              description: "Tab activated",
              content: jsonContent({
                type: "object",
                required: ["ok", "tab"],
                properties: {
                  ok: { type: "boolean" },
                  tab: { $ref: "#/components/schemas/NativeTab" },
                },
              }),
            },
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/execute": {
        post: {
          tags: ["Tabs"],
          summary:
            "Execute JavaScript in a tab via chrome.scripting.executeScript (MAIN or ISOLATED world)",
          security: bearerSecurity,
          parameters: [tabIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              required: ["code"],
              properties: {
                code: { type: "string", minLength: 1 },
                args: { type: "array", items: {} },
                world: {
                  type: "string",
                  enum: ["MAIN", "ISOLATED"],
                  default: "MAIN",
                },
                timeoutMs: { type: "integer", minimum: 100, maximum: 180000 },
              },
            }),
          },
          responses: {
            "200": {
              description: "Script return value",
              content: jsonContent({
                type: "object",
                required: ["value"],
                properties: { value: {} },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "405": errorResponses["405"],
            "413": errorResponses["413"],
            "501": errorResponses["501"],
            "502": errorResponses["502"],
            "503": errorResponses["503"],
            "504": errorResponses["504"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/interact": {
        post: {
          tags: ["Tabs"],
          summary:
            "Run CSP-safe native human-like interaction primitives (click, input, scroll, query, fetch)",
          security: bearerSecurity,
          parameters: [tabIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              required: ["action"],
              properties: {
                action: {
                  type: "string",
                  enum: ["click", "input", "scroll", "query", "fetch"],
                },
                params: { type: "object", additionalProperties: true },
                timeoutMs: { type: "integer", minimum: 100, maximum: 180000 },
              },
            }),
          },
          responses: {
            "200": {
              description: "Interaction result",
              content: jsonContent({
                type: "object",
                required: ["value"],
                properties: { value: {} },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "405": errorResponses["405"],
            "413": errorResponses["413"],
            "501": errorResponses["501"],
            "502": errorResponses["502"],
            "503": errorResponses["503"],
            "504": errorResponses["504"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/wait": {
        post: {
          tags: ["Tabs"],
          summary:
            "Wait for a URL, selector, text, goneText, captured network match, or DOM quiet window",
          security: bearerSecurity,
          parameters: [tabIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              type: "object",
              properties: {
                urlIncludes: { type: "string" },
                urlRegex: { type: "string" },
                selector: { type: "string" },
                text: { type: "string" },
                goneText: { type: "string" },
                netCaptureMatch: { type: "string" },
                world: { type: "string", enum: ["MAIN", "ISOLATED"] },
                domQuiet: {
                  oneOf: [
                    { type: "integer", minimum: 0, maximum: 30000 },
                    {
                      type: "object",
                      required: ["quietMs"],
                      properties: {
                        quietMs: {
                          type: "integer",
                          minimum: 0,
                          maximum: 30000,
                        },
                        selector: { type: "string", minLength: 1 },
                        sinceEpoch: { type: "integer", minimum: 0 },
                      },
                    },
                  ],
                },
                timeoutMs: { type: "integer", minimum: 100, maximum: 180000 },
                pollMs: { type: "integer", minimum: 50, maximum: 2000 },
              },
            }),
          },
          responses: {
            "200": {
              description: "Condition matched",
              content: jsonContent({
                type: "object",
                required: ["matched", "tab"],
                properties: {
                  matched: { type: "boolean", const: true },
                  tab: { $ref: "#/components/schemas/NativeTab" },
                  capture: {
                    $ref: "#/components/schemas/CapturedNetworkEntry",
                  },
                  domQuiet: {
                    type: "object",
                    required: ["epoch", "hidden", "settled"],
                    properties: {
                      epoch: { type: "integer" },
                      hidden: { type: "boolean" },
                      quietForMs: { type: "number" },
                      settled: { type: "boolean" },
                    },
                  },
                },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "405": errorResponses["405"],
            "413": errorResponses["413"],
            "501": errorResponses["501"],
            "502": errorResponses["502"],
            "503": errorResponses["503"],
            "504": errorResponses["504"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/network/arm": {
        post: {
          tags: ["Network"],
          summary:
            "Arm passive read-only network response capture for a specific tab",
          security: bearerSecurity,
          parameters: [tabIdParam],
          requestBody: {
            required: true,
            content: jsonContent({
              $ref: "#/components/schemas/NetCaptureConfig",
            }),
          },
          responses: {
            "200": {
              description: "Network capture armed",
              content: jsonContent({
                type: "object",
                required: ["ok", "armed", "tabId"],
                properties: {
                  ok: { type: "boolean" },
                  armed: { type: "boolean" },
                  tabId: { type: "integer" },
                },
              }),
            },
            "400": errorResponses["400"],
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
      },
      "/api/v1/tabs/{tabId}/network/captures": {
        get: {
          tags: ["Network"],
          summary: "Read buffered passive network captures for a tab",
          security: bearerSecurity,
          parameters: [
            tabIdParam,
            {
              name: "pattern",
              in: "query",
              required: false,
              schema: { type: "string" },
            },
            {
              name: "sinceIndex",
              in: "query",
              required: false,
              schema: { type: "integer", minimum: 0 },
            },
            {
              name: "consume",
              in: "query",
              required: false,
              schema: { type: "boolean" },
            },
          ],
          responses: {
            "200": {
              description: "Captured network entries",
              content: jsonContent({
                type: "object",
                required: ["entries", "total"],
                properties: {
                  entries: {
                    type: "array",
                    items: {
                      $ref: "#/components/schemas/CapturedNetworkEntry",
                    },
                  },
                  total: { type: "integer", minimum: 0 },
                },
              }),
            },
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
        delete: {
          tags: ["Network"],
          summary:
            "Clear (and optionally disarm) buffered network captures for a tab",
          security: bearerSecurity,
          parameters: [
            tabIdParam,
            {
              name: "disarm",
              in: "query",
              required: false,
              schema: { type: "boolean" },
            },
          ],
          responses: {
            "200": {
              description: "Captures cleared",
              content: jsonContent({
                type: "object",
                required: ["ok", "cleared", "disarmed"],
                properties: {
                  ok: { type: "boolean" },
                  cleared: { type: "integer", minimum: 0 },
                  disarmed: { type: "boolean" },
                },
              }),
            },
            "401": errorResponses["401"],
            "404": errorResponses["404"],
            "501": errorResponses["501"],
            "503": errorResponses["503"],
          },
        },
      },
    },
  };
}
