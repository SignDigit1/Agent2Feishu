import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  {
    test: {
      include: ["tests/**/*.test.ts", "packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    },
  },
]);
