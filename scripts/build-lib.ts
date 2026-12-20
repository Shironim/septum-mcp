#!/usr/bin/env bun
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const distDir = resolve(root, "dist");

function runOrThrow(cmd: string[], label: string): void {
  const proc = Bun.spawnSync(cmd, {
    cwd: root,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`${label} failed with exit code ${proc.exitCode}`);
  }
}

mkdirSync(distDir, { recursive: true });
rmSync(resolve(distDir, "types"), { recursive: true, force: true });
for (const entry of readdirSync(distDir)) {
  if (/\.(?:js|d\.ts|html|wasm)$/.test(entry)) {
    rmSync(resolve(distDir, entry), { force: true });
  }
}

// 1. Rebuild embedded MCP App HTML so runtime UI reflects current version
runOrThrow(["bun", "run", "scripts/build-mcp-app.ts"], "build:ui");

// 2. Bundle library (dist/index.js), parse worker (dist/parse-worker.js), and CLI (dist/septum.js)
// in one shared graph with splitting enabled so heavy deps (TypeScript, Zod, MCP SDK) are not duplicated 3x.
const bundleBuild = await Bun.build({
  entrypoints: [
    resolve(root, "src/index.ts"),
    resolve(root, "src/core/ingestion/parse-worker.ts"),
    resolve(root, "bin/septum.ts"),
  ],
  outdir: distDir,
  target: "bun",
  format: "esm",
  splitting: true,
  naming: {
    entry: "[name].[ext]",
    chunk: "chunk-[hash].[ext]",
    asset: "[name]-[hash].[ext]",
  },
});
if (!bundleBuild.success) {
  for (const log of bundleBuild.logs) console.error(log);
  process.exit(1);
}

const cliOut = resolve(distDir, "septum.js");
const cliContent = readFileSync(cliOut, "utf8");
if (!cliContent.startsWith("#!")) {
  writeFileSync(cliOut, `#!/usr/bin/env bun\n${cliContent}`, "utf8");
}
chmodSync(cliOut, 0o755);

// 4. Emit TypeScript declarations into dist/types and create dist/index.d.ts facade
runOrThrow(
  ["bun", "x", "tsc", "-p", "tsconfig.types.json"],
  "tsc declarations",
);

const emittedIndexDts = resolve(distDir, "types/src/index.d.ts");
if (!existsSync(emittedIndexDts)) {
  throw new Error(`Expected declaration file not found: ${emittedIndexDts}`);
}
writeFileSync(
  resolve(distDir, "index.d.ts"),
  'export * from "./types/src/index.js";\n',
  "utf8",
);

console.log(
  "[build:lib] Built dist/index.js, dist/index.d.ts, and dist/septum.js.",
);
