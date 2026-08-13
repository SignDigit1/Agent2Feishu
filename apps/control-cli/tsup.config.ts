import { defineConfig } from "tsup";

export default defineConfig({
  noExternal: ["@codex-feishu/bridge"],
});
