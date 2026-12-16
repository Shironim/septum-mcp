import * as fs from "node:fs";
import * as path from "node:path";
import type { ImportResolution, ResolutionTarget } from "../../types/index.ts";
import { PathContainmentError } from "../errors.ts";
import { computeContentHash } from "../ingestion/hasher.ts";
import { GO_STDLIB, PYTHON_STDLIB } from "../parser/stdlib-sets.ts";
import { probeSourcePath, readSourceFile } from "../resources/source-files.ts";
import { resolveGo } from "./languages/go.ts";
import { resolveCSharp, resolveJava } from "./languages/managed.ts";
import { resolvePhp } from "./languages/php.ts";
import { resolvePython } from "./languages/python.ts";
import { resolveRuby } from "./languages/ruby.ts";
import { resolveRust } from "./languages/rust.ts";
import type { ResolutionIO } from "./languages/shared.ts";
import { resolveTypeScript } from "./languages/typescript.ts";

export const RESOLVER_REVISION = "7";

export function isAccountedResolutionStatus(
  status: ImportResolution["status"],
): boolean {
  return status === "resolved" || status === "external" || status === "asset";
}

type LanguageStrategy = (
  io: ResolutionIO,
  target: string,
  sourceFile: string,
  statement?: string,
  packageRoots?: string[],
) => ImportResolution;

const LANGUAGE_STRATEGIES = new Map<string, LanguageStrategy>([
  [
    ".go",
    (io, target, sourceFile) => resolveGo(io, target, sourceFile, GO_STDLIB),
  ],
  [
    ".py",
    (io, target, sourceFile, _stmt, packageRoots = []) =>
      resolvePython(io, target, sourceFile, packageRoots, PYTHON_STDLIB),
  ],
  [
    ".rb",
    (io, target, sourceFile, statement) =>
      resolveRuby(io, target, sourceFile, statement),
  ],
  [".rs", (io, target, sourceFile) => resolveRust(io, target, sourceFile)],
  [
    ".java",
    (io, target, sourceFile, statement) =>
      resolveJava(io, target, sourceFile, statement),
  ],
  [
    ".cs",
    (io, target, sourceFile, statement) =>
      resolveCSharp(io, target, sourceFile, statement),
  ],
  [".php", (io, target, sourceFile) => resolvePhp(io, target, sourceFile)],
]);

const TS_LIKE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|astro|svelte)$/;

export interface VirtualTreeOverlay {
  files: ReadonlySet<string>;
  dirs: ReadonlySet<string>;
}

/** Static, workspace-contained resolution. No manifest scripts, downloads or retained cache across calls. */
export class ImportResolver {
  private root: string;
  private readonly batchCache: boolean;
  private readonly virtualTree?: VirtualTreeOverlay;
  private readonly batchReads = new Map<
    string,
    { text: string; hash: string } | null
  >();
  private readonly batchProbes = new Map<
    string,
    ReturnType<typeof probeSourcePath>
  >();
  private readonly batchDerived = new Map<string, unknown>();

  constructor(
    root: string,
    private packageRoots: string[] = [],
    options: { batchCache?: boolean; virtualTree?: VirtualTreeOverlay } = {},
  ) {
    this.root = path.resolve(root);
    this.batchCache = Boolean(options.batchCache);
    this.virtualTree = options.virtualTree;
  }

  public resolve(
    target: string,
    sourceFile: string,
    statement?: string,
  ): ImportResolution {
    const manifests: Record<string, string> = {};
    const contents = new Map<string, string | undefined>();
    let bytesRead = 0;
    const result: ImportResolution = {
      status: "unresolved",
      targets: [],
      reason: "target_not_found",
      coverage: "partial",
      resolver_revision: RESOLVER_REVISION,
      config_revision: "",
      source: { file: sourceFile, target },
    };
    const finish = (
      status: ImportResolution["status"],
      reason: string,
      targets: ResolutionTarget[] = [],
    ) => ({
      ...result,
      status,
      reason,
      targets,
      config_revision: computeContentHash(
        JSON.stringify({
          root: this.root,
          revision: RESOLVER_REVISION,
          manifests,
        }),
      ),
    });
    const probeCached = (file: string): ReturnType<typeof probeSourcePath> => {
      if (this.virtualTree) {
        if (this.virtualTree.files.has(file)) return "file";
        if (this.virtualTree.dirs.has(file)) return "directory";
      }
      if (this.batchCache) {
        const cached = this.batchProbes.get(file);
        if (cached !== undefined) return cached;
        const kind = probeSourcePath(file);
        this.batchProbes.set(file, kind);
        return kind;
      }
      return probeSourcePath(file);
    };
    const read = (file: string): string | undefined => {
      this.assertContained(file);
      if (contents.has(file)) return contents.get(file);
      if (this.batchCache && this.batchReads.has(file)) {
        const cached = this.batchReads.get(file);
        if (cached === null || cached === undefined) {
          manifests[path.relative(this.root, file)] = "missing";
          contents.set(file, undefined);
          return undefined;
        }
        contents.set(file, cached.text);
        manifests[path.relative(this.root, file)] = cached.hash;
        return cached.text;
      }
      if (probeCached(file) === "missing") {
        manifests[path.relative(this.root, file)] = "missing";
        if (this.batchCache) this.batchReads.set(file, null);
        return undefined;
      }
      const text = readSourceFile(file);
      bytesRead += Buffer.byteLength(text, "utf8");
      if (bytesRead > 16 * 1024 * 1024)
        throw new Error("resolution_source_byte_limit");
      const hash = computeContentHash(text);
      contents.set(file, text);
      if (this.batchCache) this.batchReads.set(file, { text, hash });
      manifests[path.relative(this.root, file)] = hash;
      return text;
    };

    try {
      if (target.startsWith("dynamic:"))
        return finish("unresolved", "dynamic_target");
      const source = path.resolve(this.root, sourceFile);
      this.assertContained(source);
      const ext = path.extname(source).toLowerCase();
      const io: ResolutionIO = {
        root: this.root,
        read,
        probe: probeCached,
        cache: this.batchCache ? this.batchDerived : undefined,
        check: (file) => this.assertContained(file),
        finish,
      };

      const strategy = LANGUAGE_STRATEGIES.get(ext);
      if (strategy) {
        return strategy(io, target, sourceFile, statement, this.packageRoots);
      }
      if (TS_LIKE_EXT_RE.test(ext)) {
        return resolveTypeScript(io, target, sourceFile, this.packageRoots);
      }
      return finish("unsupported", "language_resolver_unavailable");
    } catch (error) {
      if (
        error instanceof PathContainmentError ||
        (error instanceof Error && error.message.includes("outside_workspace"))
      ) {
        return finish("unsupported", "outside_workspace");
      }
      return finish(
        "unsupported",
        `manifest_or_source_error: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private assertContained(file: string): void {
    const contained = (candidate: string, root: string) =>
      candidate === root || candidate.startsWith(root + path.sep);
    const resolvedFile = path.resolve(file);
    if (
      this.batchCache &&
      this.batchDerived.get(`contained:${resolvedFile}`) === true
    )
      return;
    if (!contained(resolvedFile, this.root))
      throw new PathContainmentError("outside_workspace");
    let existing = resolvedFile;
    while (!fs.existsSync(existing) && existing !== this.root)
      existing = path.dirname(existing);
    if (fs.existsSync(existing)) {
      let realRoot = this.batchDerived.get("real_root") as string | undefined;
      if (!realRoot) {
        realRoot = fs.realpathSync(this.root);
        this.batchDerived.set("real_root", realRoot);
      }
      if (!contained(fs.realpathSync(existing), realRoot))
        throw new PathContainmentError("outside_workspace");
    }
    if (this.batchCache)
      this.batchDerived.set(`contained:${resolvedFile}`, true);
  }
}
