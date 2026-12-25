import { defineConfig } from "tsup";

// `dist/index.js` is the MCP thin process; `dist/cli.js` is the `browsermcp` CLI; `dist/daemon.js` is the shared daemon started on demand. Dependencies stay external; workspace packages are bundled
export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli/main.ts",
    daemon: "src/daemon/main.ts",
  },
  format: ["esm"],
  target: "node20",
  clean: true,
});
