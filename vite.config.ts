import { defineConfig } from "vite";
import path from "path";
import ts from "./tsconfig.json";

const externalDeps = [
  "@sigilnet/shared-tools",
  "@sigilnet/rug-guard",
  "@tensorflow/tfjs",
  "@sigilnet/qfield",
  "fs",
  "path",
  "os",
  "http",
  "https",
  "stream",
  "zlib",
  "events",
  "buffer",
  "util",
  "crypto",
  "child_process",
  "readline",
  "node:events",
  "node:net",
  "node:fs",
  "node:path",
  "node:os",
  "node:http",
  "node:https",
  "node:stream",
  "node:url",
  "node:zlib",
  "node:buffer",
  "node:util",
  "node:crypto",
  "node:child_process",
  "node:readline",
  "node:module",
  "node:perf_hooks",
  "worker_threads",
  "worker",
  "net",
  "tls",
  "dns",
  "string_decoder",
  "timers",
  "tty",
  "cluster",
  "dgram",
  "fs/promises",
  "json2csv",
  // keep only runtime externals here
];

const tsPaths =
  ts.compilerOptions &&
  "paths" in ts.compilerOptions &&
  ts.compilerOptions.paths
    ? Object.keys(ts.compilerOptions.paths).map(key => key.replace("/*", ""))
    : [];

export default defineConfig({
  build: {
    lib: {
      entry: path.resolve(process.cwd(), "src/index.ts"),
      name: "QWormhole",
      formats: ["es", "cjs"],
      fileName: format => (format === "es" ? "index.js" : "index.cjs"),
    },
    rolldownOptions: {
      platform: "node",
      output: {
        // Native binding loaders use Node globals that ESM does not supply.
        banner: chunk => chunk.fileName.endsWith(".cjs") ? "" : [
          'import { fileURLToPath as qwFilePath } from "node:url";',
          'import { dirname as qwDirname } from "node:path";',
          'const __filename = qwFilePath(import.meta.url);',
          'const __dirname = qwDirname(__filename);',
        ].join("\n"),
      },
      external: [...externalDeps, ...tsPaths],
    },
  },
});
