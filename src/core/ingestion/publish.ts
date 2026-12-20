import { existsSync, statSync, type Stats } from "node:fs";
import { relative, resolve } from "node:path";
import type {
  ArchetypeKind,
  ExtractedDependency,
  ParsedFileAST,
} from "../../types/index.ts";
import { DomainRootConflictError } from "../config/domain-ownership.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import { detectArchetype } from "../parser/extractors/base.ts";
import { PARSER_FINGERPRINT } from "../parser/language-capabilities.ts";
import { SEMANTIC_FINGERPRINT } from "../parser/semantic-revision.ts";
import { ASTParserEngine } from "../parser/tree-sitter.ts";
import {
  ImportResolver,
  RESOLVER_REVISION,
} from "../resolver/import-resolver.ts";
import { ModuleResolver } from "../resolver/module-resolver.ts";
import { rebuildSliceCatalog } from "../resolver/slice-catalog.ts";
import { shouldIgnoreSourcePath } from "../resources/ignore.ts";
import {
  readSourceFile,
  SourceFileLimitError,
  type SkippedSourceFile,
} from "../resources/source-files.ts";
import type { SourceInventory } from "../resources/source-inventory.ts";
import { captureSeptumGitBaseline } from "./git-delta.ts";
import { computeContentHash } from "./hasher.ts";
import {
  DEFAULT_PARALLEL_PARSE_THRESHOLD,
  parseFilesInWorkerPool,
} from "./parse-pool.ts";
import type {
  IngestionMetrics,
  IngestionParserEngine,
  IngestionRepository,
  IngestionRunOptions,
  VerifiedFileEntry,
} from "./types.ts";
import {
  computeSemanticRevisionState,
  verifyWorkspaceStability,
} from "./workspace-scanner.ts";

export interface PublishParsedFileInput {
  relPath: string;
  archetype: ArchetypeKind;
  contentHash: string;
  lineCount: number;
  mtimeMs: number;
  sizeBytes: number;
  ast: ParsedFileAST;
  resolvedDependencies?: Array<
    ExtractedDependency & { resolved_target_file?: string | null }
  >;
}

export interface ParseCandidateInput {
  fullPath: string;
  relPath: string;
  content: string;
  archetype: ArchetypeKind;
}

export async function parseCandidatesBatch(
  parserEngine: IngestionParserEngine,
  candidates: ReadonlyArray<ParseCandidateInput>,
  signal?: AbortSignal,
): Promise<ParsedFileAST[]> {
  let asts: ParsedFileAST[] | undefined;

  if (candidates.length >= DEFAULT_PARALLEL_PARSE_THRESHOLD) {
    const poolRes = await parseFilesInWorkerPool({
      items: candidates.map((c, index) => ({
        index,
        fullPath: c.fullPath,
        relPath: c.relPath,
        content: c.content,
        archetype: c.archetype,
      })),
      signal,
    });
    if (poolRes) {
      asts = poolRes.results.map((r) => r.ast);
    }
  }

  if (!asts) {
    asts = new Array(candidates.length);
    for (let i = 0; i < candidates.length; i++) {
      signal?.throwIfAborted();
      const c = candidates[i]!;
      asts[i] = await parserEngine.parseFile(c.fullPath, c.content);
    }
  }

  return asts;
}

export function recordSyncFailure(
  repo: IngestionRepository,
  error: unknown,
): void {
  repo.setMeta("sync_state", "error");
  repo.setMeta("sync_error", String(error));
  repo.setMeta(
    "sync_error_code",
    error instanceof DomainRootConflictError ? error.code : "",
  );
}

export function ensureParserFingerprint(
  repo: IngestionRepository,
  rebuild = false,
  preserveOnMismatch = false,
): boolean {
  const revision = PARSER_FINGERPRINT;
  const previousRevision = repo.getMeta("parser_revision");
  if (!rebuild && previousRevision === revision) return false;
  if (!rebuild && preserveOnMismatch && previousRevision) {
    return true;
  }
  repo.runInTransaction(() => {
    for (const file of repo.getAllFiles()) {
      repo.upsertFile(
        file.domain_id,
        file.path,
        file.archetype,
        "",
        file.line_count,
        -1,
        -1,
      );
    }
    repo.clearVerticalSlices();
    repo.setMeta("slices_dirty", "1");
    repo.setMeta("parser_revision", revision);
  });
  return false;
}

function resolveSingleTargetFile(
  resolver: ImportResolver,
  target: string,
  sourceFile: string,
  statement: string,
): string | null {
  const resolution = resolver.resolve(target, sourceFile, statement);
  if (resolution.status !== "resolved" || resolution.coverage === "conditional")
    return null;
  const files = [...new Set(resolution.targets.flatMap((t) => t.files))];
  return files.length === 1 ? files[0]! : null;
}

export function refreshResolvedDependencyTargets(
  repo: IngestionRepository,
  projectRoot: string,
  config: ValidatedSeptumConfig,
  options: { fullRefresh: boolean; updatedPaths: ReadonlySet<string> },
): number {
  if (!options.fullRefresh && options.updatedPaths.size === 0) return 0;

  const packageRoots = Object.values(config.domains).map(
    (domain) => domain.root,
  );
  const resolver = new ImportResolver(projectRoot, packageRoots, {
    batchCache: true,
  });
  const rows = repo.getDependencyResolutionRows(
    options.fullRefresh
      ? {}
      : { filePaths: [...options.updatedPaths], includeNullInternal: true },
  );

  const updates: Array<{ id: number; resolved_target_file: string | null }> =
    [];
  for (const row of rows) {
    const nextResolved = resolveSingleTargetFile(
      resolver,
      row.target,
      row.source_file,
      row.statement,
    );
    if ((row.resolved_target_file ?? null) !== nextResolved) {
      updates.push({ id: row.id, resolved_target_file: nextResolved });
    }
  }

  if (updates.length > 0) {
    repo.runInTransaction(() => {
      repo.updateResolvedTargetFiles(updates);
    });
  }
  return updates.length;
}

/** Apply inside the caller's transaction after checking the source hash. */
export function publishParsedFile(
  repo: IngestionRepository,
  domainId: number,
  file: PublishParsedFileInput,
  markSlicesDirty = true,
): void {
  const {
    relPath,
    archetype,
    contentHash,
    lineCount,
    mtimeMs,
    sizeBytes,
    ast,
    resolvedDependencies,
  } = file;
  const fileId = repo.upsertFile(
    domainId,
    relPath,
    archetype,
    contentHash,
    lineCount,
    mtimeMs,
    sizeBytes,
  );
  repo.replaceFileSymbols(fileId, ast.symbols);
  repo.replaceFileDependencies(
    fileId,
    resolvedDependencies ?? ast.dependencies,
  );
  if (markSlicesDirty) repo.setMeta("slices_dirty", "1");
}

export function removeIndexedFile(
  repo: IngestionRepository,
  path: string,
): void {
  repo.deleteFileByPath(path);
  repo.setMeta("slices_dirty", "1");
}

export function updateFileDiagnostics(
  repo: IngestionRepository,
  path: string,
  reason?: "file_too_large" | "unsupported",
): void {
  const skipped: SkippedSourceFile[] = JSON.parse(
    repo.getMeta("skipped_files") || "[]",
  );
  const unsupported: string[] = JSON.parse(
    repo.getMeta("unsupported_files") || "[]",
  );
  repo.setMeta(
    "skipped_files",
    JSON.stringify([
      ...skipped.filter((file) => file.path !== path),
      ...(reason === "file_too_large" ? [{ path, reason }] : []),
    ]),
  );
  repo.setMeta(
    "unsupported_files",
    JSON.stringify([
      ...unsupported.filter((file) => file !== path),
      ...(reason === "unsupported" ? [path] : []),
    ]),
  );
}

export interface FinalizeFullSyncInput {
  repo: IngestionRepository;
  verifiedFiles: Map<string, VerifiedFileEntry>;
  projectRoot: string;
  config: ValidatedSeptumConfig;
  configDigest: string;
  domainNames: string[];
  prunedDomains: string[];
  initialScan: SourceInventory;
  initialStats: ReadonlyMap<string, Stats>;
  initialEntries: ReadonlyArray<{ fullPath: string; relPath: string }>;
  inventory: string[];
  ingestedFullPaths: ReadonlySet<string>;
  updatedRelPaths: ReadonlySet<string>;
  unsupportedFiles: string[];
  skippedFiles: SkippedSourceFile[];
  filesScanned: number;
  filesUpdated: number;
  filesSkipped: number;
  removedFiles: number;
  symbolsIndexed: number;
  dependenciesIndexed: number;
  parserInvocations: number;
  startTime: number;
  scanMs: number;
  parseMs: number;
  commitMs: number;
  options: IngestionRunOptions;
}

export async function finalizeFullSync(
  input: FinalizeFullSyncInput,
): Promise<IngestionMetrics> {
  const {
    repo,
    verifiedFiles,
    projectRoot,
    config,
    configDigest,
    domainNames,
    prunedDomains,
    initialScan,
    initialStats,
    initialEntries,
    inventory,
    ingestedFullPaths,
    updatedRelPaths,
    unsupportedFiles,
    skippedFiles,
    filesScanned,
    filesUpdated,
    filesSkipped,
    removedFiles,
    symbolsIndexed,
    dependenciesIndexed,
    parserInvocations,
    startTime,
    scanMs,
    parseMs,
    commitMs,
    options,
  } = input;

  options.signal?.throwIfAborted();
  const { semanticRevision, inventoryRevision, semanticInputChanged } =
    await computeSemanticRevisionState(
      repo,
      projectRoot,
      config,
      inventory,
      options,
    );
  const extractorRevision = SEMANTIC_FINGERPRINT;
  const prevSemanticRevision = repo.getMeta("semantic_revision");
  const prevResolverRevision = repo.getMeta("resolved_targets_revision");
  const prevResolvedTargetsReady = repo.getMeta("resolved_targets_ready");

  const resolvedTargetsDirty = repo.getMeta("resolved_targets_dirty") === "1";
  const needsFullTargetRefresh = Boolean(
    options.rebuild ||
    removedFiles > 0 ||
    prunedDomains.length > 0 ||
    prevSemanticRevision !== semanticRevision ||
    semanticInputChanged ||
    prevResolverRevision !== RESOLVER_REVISION ||
    prevResolvedTargetsReady !== "1" ||
    resolvedTargetsDirty,
  );
  const updatedTargetsCount = refreshResolvedDependencyTargets(
    repo,
    projectRoot,
    config,
    {
      fullRefresh: needsFullTargetRefresh,
      updatedPaths: updatedRelPaths,
    },
  );

  options.onProgress?.({ phase: "linking", status: "start", slices: 0 });
  const sliceStart = performance.now();
  let slicesRebuilt = false;
  if (
    repo.getMeta("semantic_extractor_revision") !== extractorRevision ||
    repo.getMeta("semantic_inventory") !== inventoryRevision ||
    semanticInputChanged ||
    filesUpdated > 0 ||
    removedFiles > 0 ||
    repo.getMeta("slices_dirty") === "1" ||
    prevSemanticRevision !== semanticRevision
  ) {
    await rebuildSliceCatalog(repo, projectRoot, {
      ignorePatterns: config.settings.ignore_patterns,
      signal: options.signal,
      semanticRevision,
      inventoryRevision,
      inventory: initialScan,
    });
    slicesRebuilt = true;
  }
  const sliceMs = performance.now() - sliceStart;
  options.onProgress?.({
    phase: "linking",
    status: "done",
    slices: repo.countVerticalSlices(),
  });

  skippedFiles.push(
    ...JSON.parse(repo.getMeta("semantic_skipped_files") || "[]"),
  );
  verifyWorkspaceStability(
    projectRoot,
    config,
    initialStats,
    ingestedFullPaths,
    options.signal,
  );
  const durationMs = Math.round(performance.now() - startTime);

  // Identify uncovered eligible source files outside registered domains
  const indexedPaths = new Set(repo.getAllFiles().map((file) => file.path));
  for (const path of verifiedFiles.keys())
    if (!indexedPaths.has(path)) verifiedFiles.delete(path);
  const unsupportedSet = new Set(unsupportedFiles);
  const skippedSet = new Set(skippedFiles.map((file) => file.path));
  const uncoveredFiles = initialEntries
    .map((entry) => entry.relPath)
    .filter(
      (rel) =>
        !indexedPaths.has(rel) &&
        !unsupportedSet.has(rel) &&
        !skippedSet.has(rel),
    );

  const nextUnsupported = JSON.stringify(unsupportedFiles);
  const nextSkipped = JSON.stringify([
    ...new Map(skippedFiles.map((file) => [file.path, file])).values(),
  ]);
  const nextUncovered = JSON.stringify(uncoveredFiles);
  const prevRevision = repo.getWorkspaceRevision();
  const gitBaseline = await captureSeptumGitBaseline(projectRoot);
  const diagnosticsChanged =
    (repo.getMeta("unsupported_files") || "[]") !== nextUnsupported ||
    (repo.getMeta("skipped_files") || "[]") !== nextSkipped ||
    (repo.getMeta("uncovered_files") || "[]") !== nextUncovered;

  // Update SSOT repo_meta watermark
  repo.runInTransaction(() => {
    repo.setMeta("last_sync", new Date().toISOString());
    repo.setMeta("sync_duration_ms", String(durationMs));
    repo.setMeta("files_scanned", String(filesScanned));
    repo.setMeta("files_updated", String(filesUpdated));
    repo.setMeta("symbols_indexed", String(symbolsIndexed));
    repo.setMeta("dependencies_indexed", String(dependenciesIndexed));
    repo.setMeta("unsupported_files", nextUnsupported);
    repo.setMeta("skipped_files", nextSkipped);
    repo.setMeta("resolved_targets_dirty", "");
    repo.setMeta("uncovered_files", nextUncovered);
    repo.setMeta("resolved_targets_ready", "1");
    repo.setMeta("resolved_targets_revision", RESOLVER_REVISION);
    repo.setMeta("resolved_targets_dirty", "");
    repo.setMeta("config_digest", configDigest);
    if (gitBaseline) {
      repo.setMeta("last_synced_git_sha", gitBaseline.headSha);
      repo.setMeta(
        "last_synced_dirty_paths",
        JSON.stringify(gitBaseline.dirtyRelPaths),
      );
    } else {
      repo.setMeta("last_synced_git_sha", "");
      repo.setMeta("last_synced_dirty_paths", "[]");
    }
    if (
      prevRevision === 0 ||
      filesUpdated > 0 ||
      removedFiles > 0 ||
      prunedDomains.length > 0 ||
      updatedTargetsCount > 0 ||
      slicesRebuilt ||
      diagnosticsChanged ||
      options.rebuild
    ) {
      repo.bumpWorkspaceRevision();
    }
  });

  repo.checkpoint();

  return {
    domains_processed: domainNames.length,
    files_scanned: filesScanned,
    files_updated: filesUpdated,
    files_skipped: filesSkipped,
    symbols_indexed: symbolsIndexed,
    dependencies_indexed: dependenciesIndexed,
    parser_invocations: parserInvocations,
    duration_ms: durationMs,
    ...(prunedDomains.length > 0 ? { pruned_domains: prunedDomains } : {}),
    stage_timings_ms: {
      scan_ms: Math.round(scanMs),
      parse_ms: Math.round(parseMs),
      commit_ms: Math.round(commitMs),
      slice_ms: Math.round(sliceMs),
    },
  };
}

export async function ingestSingleFile(
  repo: IngestionRepository,
  parserEngine: IngestionParserEngine,
  projectRoot: string,
  targetFilePath: string,
  config: ValidatedSeptumConfig,
  removeFile: (path: string, reason?: "file_too_large" | "unsupported") => void,
): Promise<boolean> {
  ensureParserFingerprint(repo);
  const fullPath = resolve(targetFilePath);
  if (!existsSync(fullPath)) return false;

  let stat;
  try {
    stat = statSync(fullPath);
    if (!stat.isFile() || !ASTParserEngine.isSourceFile(fullPath)) return false;
  } catch {
    return false;
  }

  const mtimeMs = stat.mtimeMs;
  const sizeBytes = stat.size;
  const relPath = relative(projectRoot, fullPath).replace(/\\/g, "/");

  if (shouldIgnoreSourcePath(relPath, config.settings.ignore_patterns ?? [])) {
    return false;
  }

  const targetDomainName = new ModuleResolver(
    projectRoot,
    repo,
  ).resolveSourceDomain(fullPath, config);
  const targetDomainCfg = targetDomainName
    ? config.domains[targetDomainName]
    : null;

  if (!targetDomainName || !targetDomainCfg) {
    return false;
  }

  const domainId = repo.upsertDomain(targetDomainName, targetDomainCfg);
  const existingFile = repo.getFileByPath(relPath);

  let content: string;
  try {
    content = readSourceFile(fullPath);
  } catch (error) {
    if (!(error instanceof SourceFileLimitError)) throw error;
    removeFile(relPath, "file_too_large");
    return false;
  }
  const currentHash = computeContentHash(content);
  const archetype = detectArchetype(relPath, targetDomainCfg.archetypes ?? {});

  // Tier 2: Hash verification
  if (
    existingFile &&
    existingFile.domain_id === domainId &&
    existingFile.content_hash === currentHash
  ) {
    if (existingFile.archetype !== archetype) {
      repo.runInTransaction(() => {
        repo.upsertFile(
          domainId,
          relPath,
          archetype,
          currentHash,
          existingFile.line_count,
          mtimeMs,
          sizeBytes,
        );
        repo.setMeta("slices_dirty", "1");
        repo.bumpWorkspaceRevision();
      });
    } else if (
      existingFile.mtime_ms !== mtimeMs ||
      existingFile.size_bytes !== sizeBytes
    ) {
      repo.updateFileMetadataOnly(existingFile.id, mtimeMs, sizeBytes);
    }
    return false;
  }

  const lineCount = content.split("\n").length;
  const ast = await parserEngine.parseFile(fullPath, content);
  if (ast.status === "unsupported" || ast.status === "degraded") {
    removeFile(relPath, "unsupported");
    return false;
  }

  let latestHash: string | undefined;
  try {
    latestHash = computeContentHash(readSourceFile(fullPath));
  } catch {
    /* A vanished, unreadable or oversized source must not publish the parsed version. */
  }
  if (latestHash !== currentHash) {
    const message = `Source changed during synchronization: '${relPath}' changed during single-file parsing. Run sync against stable inputs.`;
    repo.setMeta("sync_state", "error");
    repo.setMeta("sync_error", message);
    throw new Error(message);
  }

  const resolver = new ImportResolver(
    projectRoot,
    Object.values(config.domains).map((domain) => domain.root),
    { batchCache: true },
  );
  const resolvedDependencies = ast.dependencies.map((dep) => ({
    ...dep,
    resolved_target_file: resolveSingleTargetFile(
      resolver,
      dep.target,
      relPath,
      dep.statement,
    ),
  }));

  repo.runInTransaction(() => {
    publishParsedFile(repo, domainId, {
      relPath,
      archetype,
      contentHash: currentHash,
      lineCount,
      mtimeMs,
      sizeBytes,
      ast,
      resolvedDependencies,
    });
    repo.clearVerticalSlices();
    updateFileDiagnostics(repo, relPath);
    repo.setMeta("resolved_targets_dirty", "1");
    repo.bumpWorkspaceRevision();
  });

  return true;
}
