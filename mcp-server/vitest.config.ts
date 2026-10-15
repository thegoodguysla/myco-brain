import { defineConfig } from "vitest/config";

// Unit tests only. memory-schema/*.test.mjs are node:test contract checks
// (node --test memory-schema/*.test.mjs) and e2e suites have their own config.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
  },
});
