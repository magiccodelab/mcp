/**
 * The MCP server's `instructions`: concise workflow, output limits, file export patterns,
 * and strict Instance vs Session distinction.
 */
export const INSTRUCTIONS = `Browser MCP controls the user's Chrome through the \`browser\` tool:
1. Batch predictable steps in one call (targets like getByLabel('Email') work without a snapshot). Add \`--wait-until\` / \`--timeout\` on \`goto\`, \`--force\` on \`click\`, or \`wait --response <glob>\` / \`wait --gone-target <target>\` when SPAs or overlays interfere.
2. Inspect & extract efficiently: \`snapshot -i\`, \`find "<text>" [-i] [--role r] [--limit N]\`, \`get markdown|links|meta\`, or \`get text|html|value|attr|box|count [--outer] [--all] [--limit N] [--offset N]\`.
3. Output limits & exports: default read cap is 10,000 chars (\`--max all\`: 75,000; whole MCP response: 80,000). Never chunk big pages manually—pass \`--path <file>\` or \`--save\` (auto temp file) to save complete output:
   - HTML: \`get html --outer --path page.html\` (or \`eval --raw --path out.html "..."\`)
   - JSON/API: \`eval --pretty --path data.json "() => ({...})"\`, \`request <id> --body-only --path api.json\`, \`console|requests --format json --save\`
   - Storage/CDP: \`cookies get --format json|header --path c.json\`, \`storage local keys\`, \`cdp ... --path out.json\`, \`cdp events --peek\`
4. \`eval\` supports \`--world isolated|main\`: use \`isolated\` for clean DOM reads on strict-CSP pages and \`main\` for page globals (\`window.__NEXT_DATA__\`). For multi-line JS or complex quotes in the CLI, prefer \`eval --stdin\` or \`batch --stdin\` with JSON \`string[][]\`.
5. Screenshots: \`screenshot [<target>] [--full] [--path <file>] [--format png|jpeg|webp] [--full-res] [--timeout <ms>]\` wakes background tabs, settles rendering, and stitches tall pages (>8192px); \`--path\` keeps full resolution by default.
6. Re-snapshot after navigating: refs from an older page fail. Check \`console --filter|--level|--format|--clear\` and \`requests --method|--status|--type|--format|--clear\` when debugging (note: in stealth \`auto\` mode, events before first CDP attach aren't captured; \`reload\` or use \`--mode debugger\`).
7. Instance vs Session (keep logins & cookies cleanly separated):
   - \`Instance (instance-xxxxxx)\` = an independent Chrome profile with its own logins, cookies, and pages (max 8). Run \`instance list\` to see \`★ default\` (global) and \`● current\` (session).
   - \`instance use <id|label>\` (or \`tab new --instance <id>\`) switches ONLY this session; \`instance default <id|label>\` (or \`--clear\`) updates the global default for new sessions.
   - \`Session (task-N)\` = your isolated tab group inside an instance (defaults to stealth \`auto\` mode: zero-CDP first, lazy debugger attach, 25s idle auto-detach).`;
