import * as path from "node:path";
import type { ImportResolution } from "../../../types/index.ts";
import {
  probeSourcePath,
  readSourceDirectory,
} from "../../resources/source-files.ts";

export interface ResolutionIO {
  root: string;
  read(file: string): string | undefined;
  probe?(file: string): ReturnType<typeof probeSourcePath>;
  cache?: Map<string, unknown>;
  check(file: string): void;
  finish(
    status: ImportResolution["status"],
    reason: string,
    targets?: ImportResolution["targets"],
  ): ImportResolution;
}

export function ancestors(io: ResolutionIO, source: string): string[] {
  let directory = path.dirname(path.resolve(io.root, source));
  io.check(directory);
  const result: string[] = [];
  for (;;) {
    result.push(directory);
    if (directory === io.root) return result;
    directory = path.dirname(directory);
  }
}

export function existingFiles(
  io: ResolutionIO,
  candidates: string[],
): string[] {
  const probe = io.probe ?? probeSourcePath;
  return [
    ...new Set(
      candidates
        .filter((file) => {
          io.check(file);
          return probe(file) === "file";
        })
        .map((file) => path.relative(io.root, file).replace(/\\/g, "/")),
    ),
  ].sort();
}

export function fileResult(
  io: ResolutionIO,
  files: string[],
  reason: string,
): ImportResolution {
  const unique = [...new Set(files)].sort();
  return io.finish(
    unique.length === 1
      ? "resolved"
      : unique.length
        ? "ambiguous"
        : "unresolved",
    reason,
    unique.map((file) => ({ kind: "file", files: [file] })),
  );
}

export function packageResult(
  io: ResolutionIO,
  files: string[],
  reason: string,
): ImportResolution {
  return io.finish(
    files.length ? "resolved" : "unresolved",
    reason,
    files.length
      ? [{ kind: "package", files: [...new Set(files)].sort() }]
      : [],
  );
}

// All discovery reads use the same tracked filesystem observations as source reads.
export function walkFiles(
  io: ResolutionIO,
  directory: string,
  accept: (file: string) => boolean,
): string[] {
  const ignored = new Set([
    ".git",
    ".septum",
    "node_modules",
    "vendor",
    "target",
    "build",
    "dist",
    "bin",
    "obj",
    ".venv",
    "__pycache__",
  ]);
  const result: string[] = [];
  let entriesSeen = 0;
  const visit = (dir: string, depth: number): void => {
    io.check(dir);
    if (probeSourcePath(dir) === "missing") return;
    if (depth > 64) throw new Error("resolution_scan_depth_limit");
    for (const entry of readSourceDirectory(dir)) {
      if (++entriesSeen > 20000) throw new Error("resolution_scan_entry_limit");
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && !ignored.has(entry.name))
        visit(file, depth + 1);
      else if ((entry.isFile() || entry.isSymbolicLink()) && accept(file)) {
        io.check(file);
        if (probeSourcePath(file) === "file") result.push(file);
      }
    }
  };
  visit(directory, 0);
  return result.sort();
}

export function toml(text: string): Record<string, any> {
  return Bun.TOML.parse(text) as Record<string, any>;
}

export function literalString(value: unknown, reason: string): string {
  if (typeof value !== "string" || /\$\(|\$\{|[<>]/.test(value))
    throw new Error(reason);
  return value;
}

export function parseJsonManifest(
  io: ResolutionIO,
  file: string,
): Record<string, any> {
  const raw = io.read(file);
  if (raw === undefined) return {};
  const cacheKey = `json:${file}`;
  if (io.cache?.has(cacheKey)) {
    return io.cache.get(cacheKey) as Record<string, any>;
  }
  const clean = raw
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) =>
      token.startsWith('"') ? token : " ",
    )
    .replace(/"(?:\\.|[^"\\])*"|,\s*[}\]]/g, (token) =>
      token.startsWith('"') ? token : token.slice(1),
    );
  const parsed = JSON.parse(clean);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("malformed_manifest");
  }
  io.cache?.set(cacheKey, parsed);
  return parsed as Record<string, any>;
}

export function filesAt(
  io: ResolutionIO,
  base: string,
  extensions: string[],
): string[] {
  io.check(base);
  const extraCandidates: string[] = [];
  if (base.endsWith(".js")) {
    const stripped = base.slice(0, -3);
    extraCandidates.push(
      stripped + ".ts",
      stripped + ".tsx",
      stripped + ".d.ts",
      path.join(stripped, "index.ts"),
    );
  } else if (base.endsWith(".mjs")) {
    const stripped = base.slice(0, -4);
    extraCandidates.push(stripped + ".mts", stripped + ".d.mts");
  } else if (base.endsWith(".cjs")) {
    const stripped = base.slice(0, -4);
    extraCandidates.push(stripped + ".cts", stripped + ".d.cts");
  } else if (base.endsWith(".jsx")) {
    const stripped = base.slice(0, -4);
    extraCandidates.push(stripped + ".tsx");
  }
  const candidates = [
    base,
    ...extraCandidates,
    ...extensions.map((ext) => base + ext),
    ...extensions.map((ext) => path.join(base, "index" + ext)),
  ];
  return existingFiles(io, candidates);
}
