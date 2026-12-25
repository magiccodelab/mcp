export type HelpFlagTypes = Record<string, "boolean" | "string">;

export type HelpCommandEntry = {
  name: string;
  category:
    | "navigation"
    | "interaction"
    | "inspection"
    | "storage"
    | "session"
    | "instance"
    | "batch"
    | "debug"
    | "cdp";
  usage: string;
  help: string;
  flags?: HelpFlagTypes;
  maxArgs?: number | null;
  capability?: "cdp";
  aliases?: string[];
  example: string;
};

export const TARGETS_HELP =
  "Targets: ref from snapshot (e12, f1e3), Playwright locator (getByRole('button', { name: 'Submit' }), getByLabel, getByText, getByPlaceholder, getByTestId), or CSS selector.";

export const MAIN_HELP_TEXT = `browsermcp — control connected Chrome profiles from CLI (shares daemon with MCP)

Concepts:
  Instance (--instance <id>) = independent Chrome profile (own cookies, logins & pages; max 8)
  Session  (--session <id>)  = isolated task tab-group (task-1, task-2...) inside an instance

Multi-agent & Instance Switching:
  S=$(browsermcp session new)                 # allocate task-N; pass --session $S or export BROWSERMCP_SESSION=$S
  browsermcp instance list                    # list instance-xxxxxx IDs, labels & default target
  browsermcp --session $S --instance <id> goto https://example.com
  browsermcp --session $S instance use <id>   # switch target instance within this session

Core Commands:
  goto <url> [--wait-until <state>] [--timeout <ms>] | back | forward | reload
  click <t> [--force] | hover <t> | drag <s> <t> | scroll down|up|top|bottom|<t> [--in <t>]
  fill <t> "<text>" [--submit] | type "<text>" | press <key> | select | check | uncheck | upload <t> <p>...
  snapshot [<t>] [-i] [--depth N] [--max N|all] [--timeout <ms>] [--path <f>|--save]
  find "<text>" [-i] [--role r] [--limit N] [--max N|all] [--timeout <ms>] [--path <f>|--save]
  get text|html|markdown|links|meta|value|attr|box|count|url|title [<t>] [--outer] [--all] [--limit N] [--offset N] [--path <f>|--save]
  eval [--world isolated|main] [--raw|--pretty] [--max N|all] [--timeout <ms>] [--path <f>|--save] "<js>" | eval --stdin
  screenshot [<t>] [--full] [--path f] [--format png|jpeg|webp] [--quality] [--scale] [--max-side] [--full-res] [--timeout]
  pdf [<path>] [--landscape] | download <url>|<t> [--path <f>] [--timeout <ms>] | dialog accept|dismiss
  wait <ms>|--text|--gone|--gone-target|--url|--response <glob>|--network|--load|--quiet <ms>|--fn "<js>"|<t>
  console [--errors] [--filter <t>] [--level <l>] [--format text|json] [--clear] [--path <f>|--save]
  requests [--static] [--filter <t>] [--method <m>] [--status <s>] [--type <t>] [--format text|json] [--clear] [--path <f>|--save]
  request <id> [--body|--body-only] [--format text|json] [--timeout <ms>] [--path <f>|--save]
  cookies get [--format text|json|header] [--path <f>|--save] | set|clear | storage local|session keys|get [--format text|json] [--path <f>|--save] | set|delete|clear
  tab list | new [--instance <id>] [<url>] | select <id> | close [<id>]
  cdp <Method> [<json>] [--max N|all] [--timeout <ms>] [--path <f>|--save] | on|events [--peek]|wait  # --caps cdp

Output Limits & Exports:
  Default read cap: 10,000 chars (--max all: 75,000). Use --path <file> or --save (auto temp file) for complete output;
  in CLI pipelines, pass --full / --no-cap to disable truncation. Prefer get html --outer or eval --raw for HTML.

Session, Instance, Daemon & Batch:
  session new|list|info|close [--all]         # new|close are CLI-only (MCP: list|info); close aliases session close
  instance list|use <id|label>|default|current  # browser aliases instance; default sets global default
  daemon start|status|restart|stop|token      # status aliases daemon status; doctor [--strict] [--json]
  batch "<cmd1>" "<cmd2>"... | batch --stdin  # JSON string[][] (starts with [) avoids quoting; or line DSL
  help [<cmd>] [--json] | version [--json]

Global Flags:
  -s, --session <id> (env: BROWSERMCP_SESSION) | -i, --instance <id> (before snapshot/find/tab; env: BROWSERMCP_INSTANCE)
  --json | -q, --quiet | --full/--no-cap | --bail/--keep-going | --mode auto|native|debugger | --port <p> | --caps cdp | -h | -V`;

export const HELP_COMMANDS: HelpCommandEntry[] = [
  {
    name: "goto",
    category: "navigation",
    usage:
      "goto <url> [--wait-until commit|domcontentloaded|load|networkidle] [--timeout <ms>]",
    help: "Opens URL in the current tab (or creates a new AI tab in your session group).",
    flags: { "wait-until": "string", timeout: "string" },
    maxArgs: 1,
    example:
      "browsermcp --session $S goto https://example.com --wait-until networkidle",
  },
  {
    name: "back",
    category: "navigation",
    usage: "back | forward | reload",
    help: "Navigates browser history or reloads the current tab.",
    maxArgs: 0,
    aliases: ["forward", "reload"],
    example: "browsermcp reload",
  },
  {
    name: "click",
    category: "interaction",
    usage:
      "click <target> [--double] [--force] [--button left|right|middle] [--modifiers ...]",
    help: "Clicks an element's center (ref e12, Playwright locator, or CSS selector). --force bypasses actionability/occlusion checks.",
    flags: {
      double: "boolean",
      force: "boolean",
      button: "string",
      modifiers: "string",
    },
    maxArgs: 1,
    example: "browsermcp click \"getByRole('button', { name: 'Sign in' })\"",
  },
  {
    name: "hover",
    category: "interaction",
    usage: "hover <target>",
    help: "Moves the pointer over the target element.",
    maxArgs: 1,
    example: "browsermcp hover e12",
  },
  {
    name: "drag",
    category: "interaction",
    usage: "drag <source> <target>",
    help: "Drags the source element onto the target element.",
    maxArgs: 2,
    example: "browsermcp drag e3 e9",
  },
  {
    name: "scroll",
    category: "interaction",
    usage:
      "scroll down|up [<px>] | scroll top|bottom | scroll <target> [--in <target>]",
    help: "Scrolls the page, a target into view, or a scrollable container (--in).",
    flags: { in: "string" },
    maxArgs: 2,
    example: "browsermcp scroll down 600",
  },
  {
    name: "fill",
    category: "interaction",
    usage: 'fill <target> "<text>" [--submit]',
    help: "Replaces an input/textarea/contenteditable value; --submit presses Enter.",
    flags: { submit: "boolean" },
    maxArgs: 2,
    example: 'browsermcp fill e4 "alice@example.com" --submit',
  },
  {
    name: "type",
    category: "interaction",
    usage: 'type "<text>" [--submit] [--slowly] [--paste]',
    help: "Types key by key into the focused element (good for autocomplete).",
    flags: { submit: "boolean", slowly: "boolean", paste: "boolean" },
    maxArgs: 1,
    example: 'browsermcp type "browsermcp" --submit',
  },
  {
    name: "press",
    category: "interaction",
    usage: "press <key>",
    help: "Presses a key or shortcut (Enter, Escape, Tab, Control+a).",
    maxArgs: 1,
    example: "browsermcp press Enter",
  },
  {
    name: "select",
    category: "interaction",
    usage: 'select <target> "<value>"...',
    help: "Selects one or more <select> options by value or label.",
    maxArgs: null,
    example: 'browsermcp select e7 "us"',
  },
  {
    name: "check",
    category: "interaction",
    usage: "check <target> | uncheck <target>",
    help: "Sets a checkbox, radio, or switch to checked or unchecked.",
    maxArgs: 1,
    aliases: ["uncheck"],
    example: "browsermcp check e8",
  },
  {
    name: "upload",
    category: "interaction",
    usage: "upload <target> <path>...",
    help: "Uploads local files to a file input or triggered file chooser.",
    maxArgs: null,
    example: "browsermcp upload e5 ./report.pdf",
  },
  {
    name: "wait",
    category: "navigation",
    usage:
      'wait <ms> | --text "<t>" | --gone "<t>" | --gone-target <target> | --url <glob> | --response <glob> | --network | --load | --quiet <ms> | --fn "<js>" | <target>',
    help: "Waits for duration, text, target disappearance, URL/network response glob, networkidle, load, DOM quiet window, JS predicate, or element visibility.",
    flags: {
      text: "string",
      gone: "string",
      "gone-target": "string",
      url: "string",
      response: "string",
      network: "boolean",
      load: "boolean",
      quiet: "string",
      fn: "string",
      timeout: "string",
    },
    maxArgs: 1,
    example: 'browsermcp wait --response "**/api/search*" --timeout 15000',
  },
  {
    name: "dialog",
    category: "interaction",
    usage: 'dialog accept ["<text>"] | dialog dismiss',
    help: "Accepts (with optional prompt text) or dismisses an open browser dialog.",
    maxArgs: 2,
    example: 'browsermcp dialog accept "confirmed"',
  },
  {
    name: "tab",
    category: "session",
    usage:
      "tab list | tab new [--instance <id>] [<url>] | tab select <id> | tab close [<id>]",
    help: "Lists tabs, opens a session AI tab (optionally in --instance), selects, or closes an AI tab.",
    flags: { instance: "string", browser: "string" },
    maxArgs: 2,
    example:
      "browsermcp tab new --instance instance-a1b2c3 https://example.com",
  },
  {
    name: "instance",
    category: "instance",
    usage:
      "instance list | instance use <id|label> | instance default [<id|label> | --clear] | instance current",
    help: "Lists Chrome profiles (max 8), binds this session (use), or gets/sets/clears the persisted global default browser.",
    flags: { clear: "boolean" },
    maxArgs: 2,
    aliases: ["browser"],
    example: "browsermcp instance default instance-a1b2c3",
  },
  {
    name: "session",
    category: "session",
    usage:
      "session new [<id>] | session list | session info [<id>] | session close [<id>] [--all]",
    help: "Allocates/closes isolated task-N sessions (CLI only; MCP exposes list|info). Never closes user tabs.",
    flags: { all: "boolean" },
    maxArgs: 2,
    aliases: ["close"],
    example: "S=$(browsermcp session new)",
  },
  {
    name: "snapshot",
    category: "inspection",
    usage:
      "snapshot [<target>] [-i] [--depth N] [--max N|all] [--timeout <ms>] [--path <file> | --save]",
    help: "Prints accessibility tree with refs (e12, f1e3). -i keeps interactive elements. Default cap 10,000 (--max all: 75,000); --path/--save exports full output.",
    flags: {
      i: "boolean",
      depth: "string",
      max: "string",
      timeout: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 1,
    example: "browsermcp snapshot -i --depth 4 --save",
  },
  {
    name: "find",
    category: "inspection",
    usage:
      'find "<text>" [-i] [--role <role>] [--limit <N>] [--max N|all] [--timeout <ms>] [--path <file> | --save]',
    help: "Prints snapshot lines matching text (case-insensitive) with ancestor context. --path/--save exports complete output.",
    flags: {
      i: "boolean",
      role: "string",
      limit: "string",
      max: "string",
      timeout: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 1,
    example: 'browsermcp find "Checkout" -i --role button --limit 10',
  },
  {
    name: "get",
    category: "inspection",
    usage:
      "get text|html|markdown|links|meta|value|box|count [<target>] [--outer] [--all] [--limit <N>] [--offset <N>] [--max N|all] [--timeout <ms>] [--path <file>|--save] | get attr <name> <target> | get url | get title",
    help: "Reads text, HTML (--outer), clean markdown, links/meta JSON, value, box, count, attr, URL, or title. Default cap 10,000 (--max all: 75,000); --path/--save saves complete output.",
    flags: {
      max: "string",
      outer: "boolean",
      all: "boolean",
      limit: "string",
      offset: "string",
      timeout: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 3,
    example: "browsermcp get html --outer --path page.html",
  },
  {
    name: "screenshot",
    category: "inspection",
    usage:
      "screenshot [<target>] [--full] [--path <file>] [--format png|jpeg|webp] [--quality <1-100>] [--scale <0.1-2>] [--max-side <px>] [--full-res] [--timeout <ms>] [--no-settle] [--keep-sticky]",
    help: "Captures a viewport, target, or tiled full-page screenshot; --path saves at full resolution by default (default timeout 90s, max 120s).",
    flags: {
      full: "boolean",
      path: "string",
      format: "string",
      quality: "string",
      scale: "string",
      "max-side": "string",
      "full-res": "boolean",
      timeout: "string",
      "no-settle": "boolean",
      "keep-sticky": "boolean",
    },
    maxArgs: 1,
    example:
      "browsermcp screenshot --full --format png --path page.png --timeout 60000",
  },
  {
    name: "pdf",
    category: "inspection",
    usage: "pdf [<path>] [--path <file>] [--landscape]",
    help: "Prints the current page to a PDF file (overwrites explicit path; auto-numbers default title.pdf).",
    flags: { landscape: "boolean", path: "string" },
    maxArgs: 1,
    example: "browsermcp pdf ./invoice.pdf",
  },
  {
    name: "download",
    category: "inspection",
    usage: "download <url>|<target> [--path <file>] [--timeout <ms>]",
    help: "Fetches a file using the page's session/cookies (max 25 MB, CORS applies; `goto` that origin first if blocked).",
    flags: { path: "string", timeout: "string" },
    maxArgs: 1,
    example: "browsermcp download e9 --path ./export.csv --timeout 30000",
  },
  {
    name: "eval",
    category: "inspection",
    usage:
      'eval [--world isolated|main] [--raw|--pretty] [--max N|all] [--timeout <ms>] [--path <file>|--save] "<js>" [<target>] | eval --stdin ...',
    help: "Runs JS in the page (JSON output by default; --raw writes strings verbatim without quotes, --pretty formats JSON). Use get html --outer for raw HTML; --path/--save saves complete output.",
    flags: {
      stdin: "boolean",
      world: "string",
      raw: "boolean",
      pretty: "boolean",
      max: "string",
      timeout: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 2,
    example:
      "browsermcp eval --world isolated --raw --path out.html --stdin <<'EOF'\n() => document.documentElement.outerHTML\nEOF",
  },
  {
    name: "cookies",
    category: "storage",
    usage:
      "cookies get [<url>] [--name <n>] [--format text|json|header] [--max N|all] [--path <file>|--save] | cookies set <name> <val> [--url|--domain|--path|--http-only|--secure|--same-site|--expires] | cookies clear [<name>] [--url]",
    help: "Reads, sets, or clears cookies for the current page URL or --url. Only `get` supports --path/--save export.",
    flags: {
      name: "string",
      url: "string",
      domain: "string",
      path: "string",
      save: "boolean",
      format: "string",
      httpOnly: "boolean",
      "http-only": "boolean",
      secure: "boolean",
      sameSite: "string",
      "same-site": "string",
      expires: "string",
      max: "string",
    },
    maxArgs: 3,
    example: "browsermcp cookies get --format header --path cookies.txt",
  },
  {
    name: "storage",
    category: "storage",
    usage:
      "storage local|session keys|get [<key>] [--format text|json] [--max N|all] [--path <file>|--save] | set <key> <value> | delete <key> | clear",
    help: "Inspects keys/sizes (`keys` and `get` support --format text|json and --path/--save) or mutates localStorage/sessionStorage.",
    flags: {
      format: "string",
      max: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 4,
    example: "browsermcp storage local get --format json --path ls.json",
  },
  {
    name: "console",
    category: "debug",
    usage:
      'console [--errors] [--level error|warn|info|log] [--filter "<text>"] [--format text|json] [--clear] [--max N|all] [--path <file>|--save]',
    help: "Prints/clears recent console messages and uncaught errors (up to 500 each). --path/--save exports complete output.",
    flags: {
      errors: "boolean",
      level: "string",
      filter: "string",
      format: "string",
      clear: "boolean",
      max: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 0,
    example: "browsermcp console --level error --format json --save",
  },
  {
    name: "requests",
    category: "debug",
    usage:
      'requests [--static] [--filter "<text>"] [--method <m>] [--status <s>] [--type <t>] [--format text|json] [--clear] [--max N|all] [--path <file>|--save]',
    help: "Lists/clears recent network requests (up to 500). --status accepts codes, 2xx/4xx/5xx, or failed. --path/--save exports complete output.",
    flags: {
      static: "boolean",
      filter: "string",
      method: "string",
      status: "string",
      type: "string",
      format: "string",
      clear: "boolean",
      max: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 0,
    example:
      "browsermcp requests --type xhr,fetch --status 4xx --format json --save",
  },
  {
    name: "request",
    category: "debug",
    usage:
      "request <id> [--body|--body-only] [--format text|json] [--timeout <ms>] [--max N|all] [--path <file>|--save]",
    help: "Shows request/response headers, post data, and body; --body-only exports the raw response body cleanly with --path/--save.",
    flags: {
      body: "boolean",
      "body-only": "boolean",
      format: "string",
      timeout: "string",
      max: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: 1,
    example: "browsermcp request 42 --body-only --path resp.json",
  },
  {
    name: "cdp",
    category: "cdp",
    usage:
      "cdp <Domain.method> [<json>] [--max N|all] [--timeout <ms>] [--path <file>|--save] | cdp on <Domain.event>... | cdp events [<Domain.event>] [--peek] [--max N|all] [--path <file>|--save] | cdp wait <Domain.event> [--timeout <ms>] [--max N|all] [--path <file>|--save]",
    help: "Sends raw CDP commands or buffers/waits for events (500 buffer; --caps cdp required). --peek preserves events; non-`on` actions support --path/--save.",
    flags: {
      peek: "boolean",
      max: "string",
      timeout: "string",
      path: "string",
      save: "boolean",
    },
    maxArgs: null,
    capability: "cdp",
    example:
      'browsermcp --caps cdp cdp Network.getResponseBody \'{"requestId":"1"}\' --path body.json',
  },
  {
    name: "batch",
    category: "batch",
    usage: 'batch "<cmd1>" "<cmd2>"... [--bail|--keep-going] | batch --stdin',
    help: "Runs multiple commands in one call; --stdin accepts JSON string[][] (starts with [, avoids shell escaping) or line DSL.",
    flags: { stdin: "boolean", bail: "boolean", "keep-going": "boolean" },
    maxArgs: null,
    example:
      'browsermcp batch --stdin --json <<< \'[["goto","https://example.com"],["get","markdown","--save"]]\'',
  },
  {
    name: "help",
    category: "session",
    usage: "help [<command>] [--json]",
    help: "Shows concise CLI overview, single-command usage, or JSON command catalog.",
    flags: { json: "boolean" },
    maxArgs: 1,
    example: "browsermcp help --json",
  },
  {
    name: "daemon",
    category: "session",
    usage:
      "daemon start|status|stop|restart|token [--port <p> | --all] [--no-idle-exit] [--rotate] [--json]",
    help: "Starts (optionally --no-idle-exit), inspects, stops, restarts local daemons, or prints/rotates the Open API Bearer token.",
    flags: {
      port: "string",
      all: "boolean",
      "no-idle-exit": "boolean",
      rotate: "boolean",
      json: "boolean",
    },
    aliases: ["status"],
    maxArgs: 1,
    example: "browsermcp daemon restart --no-idle-exit",
  },
  {
    name: "doctor",
    category: "debug",
    usage: "doctor [--port <p>] [--max-events <n>] [--strict] [--json]",
    help: "Checks CLI/daemon versions, stale dist builds, port ownership, extension capabilities, and diagnostics. Exits non-zero on errors (or warnings with --strict).",
    flags: {
      port: "string",
      "max-events": "string",
      strict: "boolean",
      json: "boolean",
    },
    maxArgs: 0,
    example: "browsermcp doctor --strict --json",
  },
  {
    name: "version",
    category: "session",
    usage: "version [--json]",
    help: "Prints CLI version, relay/client protocol versions, and running local daemon status.",
    flags: { json: "boolean" },
    maxArgs: 0,
    example: "browsermcp version --json",
  },
  {
    name: "mcp",
    category: "session",
    usage:
      "mcp [--caps cdp] [--port <port>] [--instance <id>] [--session <id>] [--mode auto|native|debugger]",
    help: "Starts the stdio MCP server (same daemon & task-session model as browsermcp).",
    flags: {
      caps: "string",
      port: "string",
      instance: "string",
      session: "string",
      mode: "string",
    },
    maxArgs: 0,
    example: "browsermcp mcp --instance instance-a1b2c3",
  },
];

export function findHelpCommand(name: string): HelpCommandEntry | undefined {
  const normalized = name.trim().toLowerCase();
  return HELP_COMMANDS.find(
    (entry) => entry.name === normalized || entry.aliases?.includes(normalized),
  );
}

export function formatCommandHelp(entry: HelpCommandEntry): string {
  const lines = [entry.usage, entry.help];
  const extras: string[] = [];
  const flagNames = entry.flags ? Object.keys(entry.flags) : [];
  if (flagNames.length > 0) {
    const formatted = flagNames.map((f) =>
      f.length === 1 ? `-${f}` : `--${f}`,
    );
    extras.push(`Flags: ${formatted.join(", ")}`);
  }
  if (entry.capability) {
    extras.push(`Requires: --caps ${entry.capability}`);
  }
  if (extras.length > 0) {
    lines.push(extras.join(" | "));
  }
  lines.push(`Example: ${entry.example}`);
  return lines.join("\n");
}

export function helpJsonPayload(command?: HelpCommandEntry): unknown {
  if (command) {
    return {
      ok: true,
      command,
    };
  }
  return {
    ok: true,
    concepts: {
      instance:
        "Independent Chrome profile with its own cookies, logins, and pages (max 8); select with --instance <id> or instance use <id>.",
      session:
        "Isolated task tab group (task-1, task-2...) inside an instance; allocate with session new and pass --session <id>.",
    },
    commands: HELP_COMMANDS,
    targets: TARGETS_HELP,
  };
}
