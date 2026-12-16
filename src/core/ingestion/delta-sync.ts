import { statSync, type Stats } from "node:fs";
import { resolve } from "node:path";
import type { FileRecord } from "../../types/index.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { IngestionParserEngine, IngestionRepository } from "./types.ts";
import { detectArchetype } from "../parser/extractors/base.ts";
import { PARSER_FINGERPRINT } from "../parser/language-capabilities.ts";
import { SEMANTIC_FINGERPRINT } from "../parser/semantic-revision.ts";
import { ASTParserEngine } from "../parser/tree-sitter.ts";
import { RESOLVER_REVISION } from "../resolver/import-resolver.ts";
import { rebuildSliceCatalog } from "../resolver/slice-catalog.ts";
import { shouldIgnoreSourcePath } from "../resources/ignore.ts";
import { RESOURCE_LIMITS } from "../resources/limits.ts";
import {
  readSourceFile,
  SourceFileLimitError,
  type SkippedSourceFile,
} from "../resources/source-files.ts";
import {
  captureSeptumGitBaseline,
  resolveSeptumGitDelta,
} from "./git-delta.ts";
import { computeContentHash } from "./hasher.ts";
import {
  parseCandidatesBatch,
  publishParsedFile,
  refreshResolvedDependencyTargets,
  removeIndexedFile,
} from "./publish.ts";
import type {
  IngestionMetrics,
  IngestionRunOptions,
  IngestionWorkState,
  VerifiedFileEntry,
} from "./types.ts";
import {
  assignDomainPrefixMap,
  countLines,
  lookupOwningDomain,
} from "./workspace-scanner.ts";

export interface DeltaSyncContext {
  repo: IngestionRepository;
  parserEngine: IngestionParserEngine;
  verifiedFiles: Map<string, VerifiedFileEntry>;
  customWorkspaceRoot?: string;
}

export async function tryRunDeltaSync(
  ctx: DeltaSyncContext,
  config: ValidatedSeptumConfig,
  projectRoot: string,
  domainNames: string[],
  configDigest: string,
  options: IngestionRunOptions,
  work: IngestionWorkState,
  startTime: number,
): Promise<IngestionMetrics | null> {
  const { repo, parserEngine, verifiedFiles, customWorkspaceRoot } = ctx;

  if (options.rebuild || options.verifyContent || options.pruneEmpty)
    return null;
  if (!work.prevSyncComplete) return null;
  if (repo.getWorkspaceRevision() === 0) return null;
  if (repo.getMeta("resolved_targets_ready") !== "1") return null;
  if (repo.getMeta("resolved_targets_revision") !== RESOLVER_REVISION)
    return null;
  if (repo.getMeta("config_digest") !== configDigest) return null;
  if (repo.getMeta("parser_revision") !== PARSER_FINGERPRINT) return null;

  const prefixToDomain = assignDomainPrefixMap(
    config,
    projectRoot,
    domainNames,
    customWorkspaceRoot,
  );
  if (!prefixToDomain) return null;

  let prevDirty: string[] = [];
  try {
    const parsed = JSON.parse(repo.getMeta("last_synced_dirty_paths") || "[]");
    if (Array.isArray(parsed))
      prevDirty = parsed.filter((p): p is string => typeof p === "string");
  } catch {
    prevDirty = [];
  }

  const delta = await resolveSeptumGitDelta(
    projectRoot,
    repo.getMeta("last_synced_git_sha") ?? null,
    prevDirty,
  );
  if (!delta.ok) return null;

  // If any newly added/changed eligible source file falls outside known domains, fall back to full sync so uncovered_files stays exact.
  const ignorePatterns = config.settings.ignore_patterns;
  const relevantChanged: Array<{
    relPath: string;
    fullPath: string;
    domainName: string;
  }> = [];
  for (const rawRel of delta.changedRelPaths) {
    const relPath = rawRel.replace(/\\/g, "/");
    if (shouldIgnoreSourcePath(relPath, ignorePatterns)) continue;
    if (!ASTParserEngine.isSourceFile(relPath)) continue;
    const domainName = lookupOwningDomain(relPath, prefixToDomain);
    if (!domainName) return null;
    relevantChanged.push({
      relPath,
      fullPath: resolve(projectRoot, relPath),
      domainName,
    });
  }

  const relevantDeleted = delta.deletedRelPaths.map((p) =>
    p.replace(/\\/g, "/"),
  );
  let uncoveredList: unknown;
  try {
    uncoveredList = JSON.parse(repo.getMeta("uncovered_files") || "[]");
  } catch {
    return null;
  }
  if (!Array.isArray(uncoveredList)) return null;
  const uncoveredSet = new Set<string>(
    uncoveredList.filter((p): p is string => typeof p === "string"),
  );
  for (const delPath of relevantDeleted) {
    if (uncoveredSet.has(delPath)) return null;
  }

  const scanMs = performance.now() - startTime;
  options.onProgress?.({
    phase: "scanning",
    status: "start",
    total: relevantChanged.length,
  });
  options.onProgress?.({
    phase: "scanning",
    status: "done",
    total: relevantChanged.length,
  });

  let parseMs = 0;
  let commitMs = 0;
  let sliceMs = 0;
  const filesScanned = relevantChanged.length;
  let filesUpdated = 0;
  let filesSkipped = 0;
  let removedFiles = 0;
  let symbolsIndexed = 0;
  let dependenciesIndexed = 0;

  const unsupportedSet = new Set<string>(
    JSON.parse(repo.getMeta("unsupported_files") || "[]"),
  );
  const skippedMap = new Map<string, SkippedSourceFile>(
    (
      JSON.parse(repo.getMeta("skipped_files") || "[]") as SkippedSourceFile[]
    ).map((s) => [s.path, s]),
  );

  const domainIdByName = new Map<string, number>();
  for (const domainName of domainNames) {
    domainIdByName.set(
      domainName,
      repo.upsertDomain(domainName, config.domains[domainName]!),
    );
  }

  const existingFilesMap = new Map<string, FileRecord>();
  for (const f of repo.getAllFiles()) existingFilesMap.set(f.path, f);

  const updatedRelPaths = new Set<string>();
  const parseCandidates: Array<{
    fullPath: string;
    relPath: string;
    domainId: number;
    content: string;
    currentHash: string;
    lineCount: number;
    archetype: ReturnType<typeof detectArchetype>;
    mtimeMs: number;
    ctimeMs: number;
    sizeBytes: number;
    ino: number;
  }> = [];
  const metadataUpdates: Array<{
    domainId: number;
    file: FileRecord;
    archetype: ReturnType<typeof detectArchetype>;
    mtimeMs: number;
    sizeBytes: number;
  }> = [];
  const removedInDelta: string[] = [];

  for (const entry of relevantChanged) {
    options.signal?.throwIfAborted();
    let stat: Stats;
    try {
      stat = statSync(entry.fullPath);
      if (!stat.isFile()) {
        if (existingFilesMap.has(entry.relPath))
          removedInDelta.push(entry.relPath);
        continue;
      }
    } catch (err: any) {
      if (err?.code === "ENOENT") {
        if (existingFilesMap.has(entry.relPath))
          removedInDelta.push(entry.relPath);
        continue;
      }
      throw err;
    }

    const existingFile = existingFilesMap.get(entry.relPath);
    const domainId = domainIdByName.get(entry.domainName)!;
    const domainCfg = config.domains[entry.domainName]!;
    const archetype = detectArchetype(
      entry.relPath,
      domainCfg.archetypes ?? {},
    );

    if (stat.size > RESOURCE_LIMITS.sourceBytes) {
      skippedMap.set(entry.relPath, {
        path: entry.relPath,
        reason: "file_too_large",
      });
      if (existingFile) removedInDelta.push(entry.relPath);
      continue;
    }
    skippedMap.delete(entry.relPath);

    let content: string;
    try {
      content = readSourceFile(entry.fullPath);
    } catch (err) {
      if (err instanceof SourceFileLimitError) {
        skippedMap.set(entry.relPath, {
          path: entry.relPath,
          reason: "file_too_large",
        });
        if (existingFile) removedInDelta.push(entry.relPath);
        continue;
      }
      throw err;
    }

    const currentHash = computeContentHash(content);
    verifiedFiles.set(entry.relPath, {
      ctime: stat.ctimeMs,
      hash: currentHash,
    });

    if (
      existingFile &&
      existingFile.domain_id === domainId &&
      existingFile.content_hash === currentHash
    ) {
      if (
        existingFile.mtime_ms !== stat.mtimeMs ||
        existingFile.size_bytes !== stat.size ||
        existingFile.archetype !== archetype
      ) {
        metadataUpdates.push({
          domainId,
          file: existingFile,
          archetype,
          mtimeMs: stat.mtimeMs,
          sizeBytes: stat.size,
        });
      }
      filesSkipped++;
      continue;
    }

    parseCandidates.push({
      fullPath: entry.fullPath,
      relPath: entry.relPath,
      domainId,
      content,
      currentHash,
      lineCount: countLines(content),
      archetype,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      sizeBytes: stat.size,
      ino: stat.ino,
    });
  }

  for (const delRel of relevantDeleted) {
    skippedMap.delete(delRel);
    unsupportedSet.delete(delRel);
    if (existingFilesMap.has(delRel)) removedInDelta.push(delRel);
  }

  if (parseCandidates.length > 0) {
    const parseStart = performance.now();
    const asts = await parseCandidatesBatch(
      parserEngine,
      parseCandidates,
      options.signal,
    );
    parseMs = performance.now() - parseStart;

    const commitStart = performance.now();
    repo.runInTransaction(() => {
      for (let i = 0; i < parseCandidates.length; i++) {
        const c = parseCandidates[i]!;
        const ast = asts[i]!;
        work.parserInvocations++;
        if (ast.status === "unsupported" || ast.status === "degraded") {
          unsupportedSet.add(c.relPath);
          if (existingFilesMap.has(c.relPath)) removedInDelta.push(c.relPath);
          continue;
        }
        unsupportedSet.delete(c.relPath);
        filesUpdated++;
        updatedRelPaths.add(c.relPath);
        symbolsIndexed += ast.symbols.length;
        dependenciesIndexed += ast.dependencies.length;
        publishParsedFile(repo, c.domainId, {
          relPath: c.relPath,
          archetype: c.archetype,
          contentHash: c.currentHash,
          lineCount: c.lineCount,
          mtimeMs: c.mtimeMs,
          sizeBytes: c.sizeBytes,
          ast,
        });
      }
    });
    commitMs += performance.now() - commitStart;
  }

  const commitMetaStart = performance.now();
  repo.runInTransaction(() => {
    for (const meta of metadataUpdates) {
      if (meta.file.archetype !== meta.archetype) {
        repo.upsertFile(
          meta.domainId,
          meta.file.path,
          meta.archetype,
          meta.file.content_hash,
          meta.file.line_count,
          meta.mtimeMs,
          meta.sizeBytes,
        );
        repo.setMeta("slices_dirty", "1");
      } else {
        repo.updateFileMetadataOnly(meta.file.id, meta.mtimeMs, meta.sizeBytes);
      }
    }
    for (const delRel of removedInDelta) {
      removedFiles++;
      removeIndexedFile(repo, delRel);
      verifiedFiles.delete(delRel);
    }
  });
  commitMs += performance.now() - commitMetaStart;

  options.onProgress?.({
    phase: "parsing",
    status: "done",
    processed: filesScanned,
    total: filesScanned,
  });
  options.onProgress?.({
    phase: "resolving",
    status: "done",
    symbols: symbolsIndexed,
    dependencies: dependenciesIndexed,
  });

  const resolvedTargetsDirty = repo.getMeta("resolved_targets_dirty") === "1";
  const updatedTargetsCount = refreshResolvedDependencyTargets(
    repo,
    projectRoot,
    config,
    {
      fullRefresh: removedFiles > 0 || resolvedTargetsDirty,
      updatedPaths: updatedRelPaths,
    },
  );

  options.onProgress?.({ phase: "linking", status: "start", slices: 0 });
  const sliceStart = performance.now();
  let slicesRebuilt = false;
  const prevSemanticRevision = repo.getMeta("semantic_revision");
  const extractorRevision = SEMANTIC_FINGERPRINT;
  if (
    filesUpdated > 0 ||
    removedFiles > 0 ||
    repo.getMeta("slices_dirty") === "1" ||
    repo.getMeta("semantic_extractor_revision") !== extractorRevision ||
    !prevSemanticRevision
  ) {
    await rebuildSliceCatalog(repo, projectRoot, {
      ignorePatterns,
      signal: options.signal,
      semanticRevision: prevSemanticRevision ?? undefined,
      inventoryRevision: repo.getMeta("semantic_inventory") ?? undefined,
    });
    slicesRebuilt = true;
  }
  sliceMs = performance.now() - sliceStart;
  options.onProgress?.({
    phase: "linking",
    status: "done",
    slices: repo.countVerticalSlices(),
  });

  const nextUnsupported = JSON.stringify([...unsupportedSet]);
  const nextSkipped = JSON.stringify([...skippedMap.values()]);
  const baseline = await captureSeptumGitBaseline(projectRoot);
  const prevRevision = repo.getWorkspaceRevision();
  const durationMs = Math.round(performance.now() - startTime);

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
    if (baseline) {
      repo.setMeta("last_synced_git_sha", baseline.headSha);
      repo.setMeta(
        "last_synced_dirty_paths",
        JSON.stringify(baseline.dirtyRelPaths),
      );
    }
    if (
      prevRevision === 0 ||
      filesUpdated > 0 ||
      removedFiles > 0 ||
      updatedTargetsCount > 0 ||
      slicesRebuilt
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
    parser_invocations: work.parserInvocations,
    duration_ms: durationMs,
    stage_timings_ms: {
      scan_ms: Math.round(scanMs),
      parse_ms: Math.round(parseMs),
      commit_ms: Math.round(commitMs),
      slice_ms: Math.round(sliceMs),
    },
  };
}
