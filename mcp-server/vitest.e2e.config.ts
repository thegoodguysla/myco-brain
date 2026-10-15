import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.e2e.ts"],
    // The suites share one fixture database; one suite's writes must not land
    // in the middle of another's "nothing left to do" checks.
    fileParallelism: false,
  },
});
