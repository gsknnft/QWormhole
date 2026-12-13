import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  test: {
    // `root` pins every other path to THIS package. Without it, `dir: "src"`
    // and `include` both resolve against the CWD, so invoking this config from
    // the repo root pointed them at <repo>/src and collected 7,470 files from
    // the whole monorepo instead of this package's ~36. Correct under
    // `pnpm --filter`, catastrophic from anywhere else.
    root: __dirname,
    dir: "test",
    include: ["**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    environment: "node",
    globals: true,
    mockReset: true,
    // Test timeouts to prevent hanging
    testTimeout: 30000,
    hookTimeout: 10000,
    teardownTimeout: 5000,
    // Use forks pool so every worker runs in an isolated process (helps Windows socket teardown)
    pool: "forks",
    // Disable file parallelism to reduce memory usage and ensure clean teardown
    fileParallelism: false,
    coverage: {
      enabled: false, // Disabled by default to prevent memory issues; enable with --coverage
      include: ["src/**/*.ts"],
      provider: "v8",
      reporter: ["text", "lcov"],
    },
    alias: {
      qwormhole: path.resolve(__dirname, "src"),
    },
  },
});
