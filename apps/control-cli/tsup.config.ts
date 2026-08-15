import { defineConfig } from "tsup";

export default defineConfig({
  noExternal: ["@codex-feishu/bridge", "@codex-feishu/core", "@codex-feishu/feishu"],
  external: ["better-sqlite3"],
});
