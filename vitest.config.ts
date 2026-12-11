import path from "node:path";
import { defineConfig } from "vitest/config";

const root = import.meta.dirname;

export default defineConfig({
  resolve: {
    alias: {
      "@baton-sh/core": path.resolve(root, "packages/core/src/index.ts"),
      "@baton-sh/drivers": path.resolve(root, "packages/drivers/src/index.ts"),
      "@baton-sh/mcp-server": path.resolve(root, "packages/mcp-server/src/index.ts"),
      "@baton-sh/channel-lark": path.resolve(root, "packages/channel-lark/src/index.ts"),
      "@baton-sh/web": path.resolve(root, "packages/web/src/index.ts"),
      "@baton-sh/cli": path.resolve(root, "packages/cli/src/index.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["packages/*/tests/**/*.test.ts", "tests/**/*.test.ts"],
    testTimeout: 20000,
  },
});
