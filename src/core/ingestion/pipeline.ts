import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type {
  DomainConfig,
  FileRecord,
  ParsedFileAST,
} from "../../types/index.ts";
import {
  assertUniqueDomainRoots,
  domainNameKey,
  DomainRootConflictError,
} from "../config/domain-ownership.ts";
import { ConfigLoader } from "../config/loader.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import { TopologyDetector } from "../discovery/topology-detector.ts";
import { SyncConflictError } from "../errors.ts";
import { detectArchetype } from "../parser/extractors/base.ts";
import { ASTParserEngine } from "../parser/tree-sitter.ts";
import { RESOLVER_REVISION } from "../resolver/import-resolver.ts";
import {
  isPathContained,
  resolveWorkspaceRoot,
} from "../resolver/path-resolver.ts";
import { RESOURCE_LIMITS } from "../resources/limits.ts";
import {
  readSourceFile,
  SourceFileLimitError,
  type SkippedSourceFile,
} from "../resources/source-files.ts";
import { SeptumTelemetry } from "../telemetry/telemetry.ts";
import { tryRunDeltaSync } from "./delta-sync.ts";
import { computeContentHash } from "./hasher.ts";
import { DEFAULT_PARALLEL_PARSE_THRESHOLD } from "./parse-pool.ts";
import {
  ensureParserFingerprint,
  finalizeFullSync,
  ingestSingleFile,
  parseCandidatesBatch,
  publishParsedFile,
  recordSyncFailure,
  refreshResolvedDependencyTargets,
  removeIndexedFile,
  updateFileDiagnostics,
} from "./publish.ts";
import type {
  IngestionMetrics,
  IngestionParserEngine,
  IngestionRepository,
  IngestionRunOptions,
  IngestionWorkState,
  VerifiedFileEntry,
} from "./types.ts";
import {
  collectDomainFiles,
  countLines,
  resolveEffectiveWorkspaceRoot,
  scanAndPartitionWorkspace,
} from "./workspace-scanner.ts";

export type { IngestionMetrics, IngestionProgressEvent } from "./types.ts";

export class IngestionPipeline {
  // Only trust metadata already content-verified by this pipeline instance.
  // ctime catches edits which deliberately preserve size and mtime.
  private verifiedFiles = new Map<string, VerifiedFileEntry>();
  private repo: IngestionRepository;
  private parserEngine: IngestionParserEngine;
  private customWorkspaceRoot?: string;

  constructor(
    repo: IngestionRepository,
    workspaceRoot?: string,
    parserEngine?: IngestionParserEngine,
  ) {
    this.repo = repo;
    this.parserEngine = parserEngine ?? new ASTParserEngine();
    if (workspaceRoot) {
      this.customWorkspaceRoot = resolve(workspaceRoot);
    }
  }

  public async run(
    config: ValidatedSeptumConfig,
    options: IngestionRunOptions = {},
  ): Promise<IngestionMetrics> {
    const workspaceRoot = resolveEffectiveWorkspaceRoot(
      this.customWorkspaceRoot,
      config,
      Object.values(config.domains)[0]?.root ?? ".",
    );
    const prevSyncComplete = this.repo.getMeta("sync_state") === "complete";
    this.repo.setMeta("workspace_root", workspaceRoot);
    this.repo.setMeta("settings_json", JSON.stringify(config.settings));
    this.repo.setMeta("resolver_revision", RESOLVER_REVISION);
    this.repo.setMeta("sync_state", "running");
    const work: IngestionWorkState = { parserInvocations: 0, prevSyncComplete };
    try {
      let result: IngestionMetrics | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          result = await this.runSync(config, options, work);
          break;
        } catch (error) {
          const isSyncConflict =
            error instanceof SyncConflictError ||
            (error instanceof Error &&
              error.message.startsWith(
                "Source changed during synchronization:",
              ));
          if (attempt || !isSyncConflict) throw error;
          options.signal?.throwIfAborted();
        }
      }
      this.repo.setMeta("sync_state", "complete");
      this.repo.setMeta("sync_error", "");
      this.repo.setMeta("sync_error_code", "");
      SeptumTelemetry.recordSystemEvent({
        level: "INFO",
        component: "ingestion",
        event: "ingestion_completed",
        fields: {
          state_previous: "running",
          state_current: "complete",
          files_scanned: result!.files_scanned,
          files_updated: result!.files_updated,
          files_skipped: result!.files_skipped,
          parser_invocations: result!.parser_invocations,
          duration_ms: result!.duration_ms,
          ...(result!.stage_timings_ms ?? {}),
        },
        workspaceRoot,
        emitStderr: false,
      });
      return result!;
    } catch (error) {
      recordSyncFailure(this.repo, error);
      SeptumTelemetry.recordSystemEvent({
        level: "ERROR",
        component: "ingestion",
        event: "ingestion_failed",
        fields: {
          state_previous: "running",
          state_current: "error",
          error_code:
            error instanceof DomainRootConflictError ? error.code : undefined,
          message: (error instanceof Error
            ? error.message
            : String(error)
          ).slice(0, 256),
        },
        workspaceRoot,
        emitStderr: false,
      });
      throw error;
    }
  }

  private async runSync(
    config: ValidatedSeptumConfig,
    options: IngestionRunOptions,
    work: IngestionWorkState,
  ): Promise<IngestionMetrics> {
    const startTime = performance.now();
    let parseMs = 0;
    let commitMs = 0;
    let filesScanned = 0;
    let filesUpdated = 0;
    let filesSkipped = 0;
    let symbolsIndexed = 0;
    let dependenciesIndexed = 0;
    const unsupportedFiles: string[] = [];
    const skippedFiles: SkippedSourceFile[] = [];
    const ingestedFullPaths = new Set<string>();
    const updatedRelPaths = new Set<string>();
    let removedFiles = 0;

    let domainNames = Object.keys(config.domains);
    const hasExplicitDomains = domainNames.length > 0;
    const projectRoot = this.customWorkspaceRoot || resolveWorkspaceRoot();

    // Existing SQLite ownership precedes inference when the caller omits domains.
    if (domainNames.length === 0) {
      const discovered = this.repo.getAllDomains().length
        ? ConfigLoader.loadFromRepository(this.repo).domains
        : this.autoDiscoverDomains(projectRoot);
      for (const [dName, dCfg] of Object.entries(discovered)) {
        config.domains[dName] = {
          root: dCfg.root,
          ...(dCfg.role ? { role: dCfg.role } : {}),
          description: dCfg.description,
          allowed_dependencies: dCfg.allowed_dependencies || [],
          forbidden_dependencies: dCfg.forbidden_dependencies || [],
          archetypes: dCfg.archetypes || {},
          ...(dCfg.layer_policy ? { layer_policy: dCfg.layer_policy } : {}),
        };
      }
      domainNames = Object.keys(config.domains);
    }
    this.assertDomainOwnership(config, projectRoot);
    if (hasExplicitDomains) {
      const pruned = this.repo.pruneDomainsNotIn(domainNames);
      if (pruned.prunedDomains > 0) {
        removedFiles += pruned.removedFiles;
        this.repo.setMeta("slices_dirty", "1");
      }
    }
    const fingerprintMismatchPreserved = ensureParserFingerprint(
      this.repo,
      options.rebuild,
      options.preserveOnFingerprintMismatch,
    );
    if (fingerprintMismatchPreserved) {
      SeptumTelemetry.recordSystemEvent({
        level: "WARN",
        component: "ingestion",
        event: "parser_fingerprint_mismatch_preserved",
        fields: {
          previous_revision: this.repo.getMeta("parser_revision") ?? "",
          current_revision: "preserved",
        },
        workspaceRoot: projectRoot,
      });
    }
    const configDigest = computeContentHash(JSON.stringify(config));
    const deltaMetrics = await tryRunDeltaSync(
      {
        repo: this.repo,
        parserEngine: this.parserEngine,
        verifiedFiles: this.verifiedFiles,
        customWorkspaceRoot: this.customWorkspaceRoot,
      },
      config,
      projectRoot,
      domainNames,
      configDigest,
      options,
      work,
      startTime,
    );
    if (deltaMetrics) {
      return deltaMetrics;
    }

    const {
      initialScan,
      initialStats,
      initialEntries,
      inventory,
      entriesByDomain,
      scanMs,
    } = scanAndPartitionWorkspace(
      config,
      projectRoot,
      domainNames,
      this.customWorkspaceRoot,
      options,
    );
    const totalEstimatedFiles = initialEntries.length;
    const batchFilesLimit =
      options.rebuild && totalEstimatedFiles >= 500
        ? 250
        : RESOURCE_LIMITS.batchFiles;
    const batchBytesLimit =
      options.rebuild && totalEstimatedFiles >= 500
        ? 4 * 1024 * 1024
        : RESOURCE_LIMITS.batchBytes;

    const existingFilesMap = new Map<string, FileRecord>();
    const existingFilesByDomain = new Map<number, Map<string, FileRecord>>();
    for (const f of this.repo.getAllFiles()) {
      existingFilesMap.set(f.path, f);
      let domainFiles = existingFilesByDomain.get(f.domain_id);
      if (!domainFiles) {
        domainFiles = new Map();
        existingFilesByDomain.set(f.domain_id, domainFiles);
      }
      domainFiles.set(f.path, f);
    }

    for (const domainName of domainNames) {
      const domainCfg = config.domains[domainName];
      if (!domainCfg) continue;
      const domainId = this.repo.upsertDomain(domainName, domainCfg);
      const workspaceRoot = resolveEffectiveWorkspaceRoot(
        this.customWorkspaceRoot,
        config,
        domainCfg.root,
      );
      // SV-02: Enforce workspace containment during ingestion (reject traversal/symlink escape)
      if (!isPathContained(domainCfg.root, workspaceRoot)) {
        throw new Error(
          `Domain root '${domainCfg.root}' for domain '${domainName}' escapes workspace boundary '${workspaceRoot}'.`,
        );
      }
      const absDomainRoot = resolve(workspaceRoot, domainCfg.root);

      try {
        const rootStat = statSync(absDomainRoot);
        if (!rootStat.isDirectory()) {
          throw new Error(
            `Domain root '${domainCfg.root}' is not a directory.`,
          );
        }
      } catch (err: any) {
        if (err?.code === "ENOENT") {
          const domainFiles = existingFilesByDomain.get(domainId);
          if (domainFiles) {
            removedFiles += domainFiles.size;
            for (const p of domainFiles.keys()) existingFilesMap.delete(p);
            existingFilesByDomain.delete(domainId);
          }
          this.repo.files.deleteFilesNotInPaths(domainId, []);
          if (removedFiles) this.repo.setMeta("slices_dirty", "1");
          continue;
        }
        // SV-01: Permission or I/O failure (EACCES, EPERM, EIO). Do NOT prune, propagate error!
        throw new Error(
          `Failed to access domain root '${domainCfg.root}' for domain '${domainName}': ${err.message || err}`,
        );
      }

      const collectedFiles =
        workspaceRoot === projectRoot
          ? (entriesByDomain.get(domainName) ?? [])
          : collectDomainFiles(
              absDomainRoot,
              workspaceRoot,
              config.settings.ignore_patterns,
              domainNames
                .filter((name) => name !== domainName)
                .flatMap((name) => {
                  const otherCfg = config.domains[name];
                  return otherCfg
                    ? [
                        relative(
                          workspaceRoot,
                          resolve(workspaceRoot, otherCfg.root),
                        ).replace(/\\/g, "/"),
                      ]
                    : [];
                })
                .filter((child) => {
                  const fromParent = relative(
                    absDomainRoot,
                    resolve(workspaceRoot, child),
                  ).replace(/\\/g, "/");
                  return (
                    fromParent !== "" &&
                    fromParent !== ".." &&
                    !fromParent.startsWith("../") &&
                    !isAbsolute(fromParent)
                  );
                }),
              options.signal,
            );
      const activeRelPaths = new Set<string>();

      const pendingMetadataUpdates: Array<{
        id: number;
        mtimeMs: number;
        sizeBytes: number;
        file: FileRecord;
        archetype: ReturnType<typeof detectArchetype>;
      }> = [];

      const pendingUpdates: Array<{
        fullPath: string;
        relPath: string;
        contentHash: string;
        lineCount: number;
        archetype: ReturnType<typeof detectArchetype>;
        mtimeMs: number;
        ctimeMs: number;
        sizeBytes: number;
        ino: number;
        ast: ParsedFileAST;
      }> = [];

      let batchBytes = 0;
      const commitBatch = () => {
        for (const item of pendingUpdates) {
          let changed = false;
          try {
            const s = statSync(item.fullPath);
            if (
              s.size !== item.sizeBytes ||
              s.mtimeMs !== item.mtimeMs ||
              s.ctimeMs !== item.ctimeMs ||
              s.ino !== item.ino
            ) {
              changed = true;
            }
          } catch (error: any) {
            if (error?.code === "ENOENT") {
              throw new SyncConflictError(
                `Source changed during synchronization: '${item.relPath}'. Run sync again after the file stops changing.`,
              );
            }
            throw error;
          }
          if (changed) {
            let currentHash: string | undefined;
            try {
              currentHash = existsSync(item.fullPath)
                ? computeContentHash(readSourceFile(item.fullPath))
                : undefined;
            } catch (error: any) {
              if (error?.code !== "ENOENT") throw error;
            }
            if (currentHash !== item.contentHash) {
              throw new SyncConflictError(
                `Source changed during synchronization: '${item.relPath}'. Run sync again after the file stops changing.`,
              );
            }
          }
        }
        const commitStart = performance.now();
        this.repo.runInTransaction(() => {
          for (const meta of pendingMetadataUpdates) {
            if (meta.file.archetype !== meta.archetype) {
              this.repo.upsertFile(
                domainId,
                meta.file.path,
                meta.archetype,
                meta.file.content_hash,
                meta.file.line_count,
                meta.mtimeMs,
                meta.sizeBytes,
              );
              this.repo.setMeta("slices_dirty", "1");
            } else {
              this.repo.updateFileMetadataOnly(
                meta.id,
                meta.mtimeMs,
                meta.sizeBytes,
              );
            }
          }

          for (const item of pendingUpdates) {
            publishParsedFile(this.repo, domainId, item, false);
            symbolsIndexed += item.ast.symbols.length;
            dependenciesIndexed += item.ast.dependencies.length;
          }
          if (pendingUpdates.length > 0) {
            this.repo.setMeta("slices_dirty", "1");
          }
        });
        commitMs += performance.now() - commitStart;
        pendingUpdates.length = 0;
        pendingMetadataUpdates.length = 0;
        batchBytes = 0;
      };

      const pendingParseCandidates: Array<{
        fullPath: string;
        relPath: string;
        content: string;
        currentHash: string;
        lineCount: number;
        archetype: ReturnType<typeof detectArchetype>;
        mtimeMs: number;
        ctimeMs: number;
        sizeBytes: number;
        ino: number;
        existingFile?: FileRecord;
      }> = [];
      let candidateBytes = 0;
      const useWorkerBatchWindow =
        collectedFiles.length >= DEFAULT_PARALLEL_PARSE_THRESHOLD;
      const workerBatchFilesLimit = useWorkerBatchWindow
        ? Math.max(batchFilesLimit, 500)
        : batchFilesLimit;
      const workerBatchBytesLimit = useWorkerBatchWindow
        ? Math.max(batchBytesLimit, 8 * 1024 * 1024)
        : batchBytesLimit;

      const handleParsedResult = (
        c: (typeof pendingParseCandidates)[number],
        ast: ParsedFileAST,
      ) => {
        if (ast.status === "unsupported" || ast.status === "degraded") {
          unsupportedFiles.push(c.relPath);
          if (c.existingFile) removedFiles++;
          this.repo.deleteFileByPath(c.relPath);
          this.repo.setMeta("slices_dirty", "1");
          if (ast.status === "degraded") {
            SeptumTelemetry.recordSystemEvent({
              level: "WARN",
              component: "ingestion",
              event: "parser_degraded_isolated",
              fields: {
                file: c.relPath,
                diagnostics: ast.diagnostics
                  ?.map((d) => `${d.code}: ${d.message}`)
                  .join("; ")
                  .slice(0, 200),
              },
              workspaceRoot: projectRoot,
              emitStderr: false,
            });
          }
          return;
        }

        filesUpdated++;
        updatedRelPaths.add(c.relPath);
        batchBytes += c.sizeBytes;
        pendingUpdates.push({
          fullPath: c.fullPath,
          relPath: c.relPath,
          contentHash: c.currentHash,
          lineCount: c.lineCount,
          archetype: c.archetype,
          mtimeMs: c.mtimeMs,
          ctimeMs: c.ctimeMs,
          sizeBytes: c.sizeBytes,
          ino: c.ino,
          ast,
        });
      };

      const flushParseCandidates = async () => {
        if (pendingParseCandidates.length === 0) return;
        options.signal?.throwIfAborted();
        const parseStart = performance.now();
        const asts = await parseCandidatesBatch(
          this.parserEngine,
          pendingParseCandidates,
          options.signal,
        );
        parseMs += performance.now() - parseStart;

        for (let i = 0; i < pendingParseCandidates.length; i++) {
          const c = pendingParseCandidates[i]!;
          work.parserInvocations++;
          handleParsedResult(c, asts[i]!);
          if (
            pendingUpdates.length >= batchFilesLimit ||
            (batchBytes >= batchBytesLimit && pendingUpdates.length > 0)
          ) {
            commitBatch();
          }
        }
        pendingParseCandidates.length = 0;
        candidateBytes = 0;
      };

      for (const { fullPath, relPath } of collectedFiles) {
        options.signal?.throwIfAborted();
        if (pendingMetadataUpdates.length >= batchFilesLimit) commitBatch();
        filesScanned++;
        if (filesScanned % RESOURCE_LIMITS.batchFiles === 0) {
          options.onProgress?.({
            phase: "parsing",
            status: "progress",
            processed: filesScanned,
            total: totalEstimatedFiles,
          });
          await new Promise<void>((done) => setTimeout(done, 0));
          options.signal?.throwIfAborted();
        }
        activeRelPaths.add(relPath);

        let stat = initialStats.get(fullPath);
        if (!stat) {
          try {
            stat = statSync(fullPath);
          } catch (error: any) {
            if (error?.code === "ENOENT") continue;
            throw new Error(
              `Failed to inspect source '${relPath}': ${error?.message || error}`,
            );
          }
        }

        const mtimeMs = stat.mtimeMs;
        const sizeBytes = stat.size;
        const existingFile = existingFilesMap.get(relPath);

        const archetype = detectArchetype(relPath, domainCfg.archetypes ?? {});
        if (sizeBytes > RESOURCE_LIMITS.sourceBytes) {
          skippedFiles.push({ path: relPath, reason: "file_too_large" });
          if (existingFile) removedFiles++;
          this.repo.deleteFileByPath(relPath);
          this.repo.setMeta("slices_dirty", "1");
          continue;
        }
        // Fast sync trusts metadata; explicit verification and rebuilds read bytes.
        if (
          !options.verifyContent &&
          !options.rebuild &&
          existingFile &&
          existingFile.domain_id === domainId &&
          existingFile.mtime_ms === mtimeMs &&
          existingFile.size_bytes === sizeBytes &&
          existingFile.archetype === archetype &&
          this.verifiedFiles.get(relPath)?.ctime === stat.ctimeMs &&
          this.verifiedFiles.get(relPath)?.hash === existingFile.content_hash
        ) {
          filesSkipped++;
          continue;
        }
        if (
          pendingParseCandidates.length >= workerBatchFilesLimit ||
          (candidateBytes + sizeBytes > workerBatchBytesLimit &&
            pendingParseCandidates.length > 0)
        ) {
          await flushParseCandidates();
          await new Promise<void>((done) => setTimeout(done, 0));
          options.signal?.throwIfAborted();
        }
        let content: string;
        try {
          content = readSourceFile(fullPath);
        } catch (error) {
          if (!(error instanceof SourceFileLimitError)) throw error;
          skippedFiles.push({ path: relPath, reason: "file_too_large" });
          if (existingFile) removedFiles++;
          this.repo.deleteFileByPath(relPath);
          this.repo.setMeta("slices_dirty", "1");
          continue;
        }
        const currentHash = computeContentHash(content);
        this.verifiedFiles.set(relPath, {
          ctime: stat.ctimeMs,
          hash: currentHash,
        });

        if (
          existingFile &&
          existingFile.domain_id === domainId &&
          existingFile.content_hash === currentHash
        ) {
          // Content identical despite mtime bump (e.g. touch) - queue metadata update for batch transaction
          if (
            existingFile.mtime_ms !== mtimeMs ||
            existingFile.size_bytes !== sizeBytes ||
            existingFile.archetype !== archetype
          ) {
            pendingMetadataUpdates.push({
              id: existingFile.id,
              mtimeMs,
              sizeBytes,
              file: existingFile,
              archetype,
            });
          }
          filesSkipped++;
          continue;
        }

        const lineCount = countLines(content);
        ingestedFullPaths.add(fullPath);
        candidateBytes += sizeBytes;
        pendingParseCandidates.push({
          fullPath,
          relPath,
          content,
          currentHash,
          lineCount,
          archetype,
          mtimeMs,
          ctimeMs: stat.ctimeMs,
          sizeBytes,
          ino: stat.ino,
          existingFile,
        });
      }

      await flushParseCandidates();
      commitBatch();
      this.repo.runInTransaction(() => {
        // State Reconciliation: Prune deleted files from DB using domain-bucketed existingFilesByDomain
        const domainFiles = existingFilesByDomain.get(domainId);
        if (!domainFiles) return;
        for (const existingPath of domainFiles.keys()) {
          if (!activeRelPaths.has(existingPath)) {
            removedFiles++;
            removeIndexedFile(this.repo, existingPath);
            existingFilesMap.delete(existingPath);
            domainFiles.delete(existingPath);
          }
        }
      });
    }

    let prunedDomains: string[] = [];
    if (options.pruneEmpty) {
      const pruned = this.repo.pruneEmptyDomains();
      prunedDomains = pruned.prunedDomains;
      if (prunedDomains.length > 0) {
        const prunedSet = new Set(
          prunedDomains.map((name) => name.toLowerCase()),
        );
        for (const key of Object.keys(config.domains)) {
          if (prunedSet.has(key.toLowerCase())) {
            delete config.domains[key];
          }
        }
        domainNames = Object.keys(config.domains);
        this.repo.setMeta("slices_dirty", "1");
      }
    }

    options.onProgress?.({
      phase: "parsing",
      status: "done",
      processed: filesScanned,
      total: totalEstimatedFiles,
    });
    options.onProgress?.({
      phase: "resolving",
      status: "done",
      symbols: symbolsIndexed,
      dependencies: dependenciesIndexed,
    });

    return finalizeFullSync({
      repo: this.repo,
      verifiedFiles: this.verifiedFiles,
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
      parserInvocations: work.parserInvocations,
      startTime,
      scanMs,
      parseMs,
      commitMs,
      options,
    });
  }

  public autoDiscoverDomains(
    projectRoot: string,
  ): Record<string, DomainConfig> {
    return TopologyDetector.detect(projectRoot).domains;
  }

  public assertDomainOwnership(
    config: ValidatedSeptumConfig,
    projectRoot: string,
  ): void {
    const proposedNames = new Set(
      Object.keys(config.domains).map(domainNameKey),
    );
    const retained = Object.fromEntries(
      this.repo
        .getAllDomains()
        .filter((domain) => !proposedNames.has(domainNameKey(domain.name)))
        .map((domain) => [domain.name, { root: domain.root_path }]),
    );
    assertUniqueDomainRoots({ ...retained, ...config.domains }, projectRoot);
  }

  public refreshDependencyTargets(
    config: ValidatedSeptumConfig,
    options: { fullRefresh?: boolean; updatedPaths?: ReadonlySet<string> } = {},
  ): number {
    const resolvedTargetsDirty =
      this.repo.getMeta("resolved_targets_dirty") === "1";
    const fullRefresh = Boolean(options.fullRefresh || resolvedTargetsDirty);
    const updatedPaths = options.updatedPaths ?? new Set<string>();
    if (!fullRefresh && updatedPaths.size === 0) return 0;

    const projectRoot = resolveEffectiveWorkspaceRoot(
      this.customWorkspaceRoot,
      config,
      Object.values(config.domains)[0]?.root ?? ".",
    );
    let effectiveConfig = config;
    if (Object.keys(config.domains).length === 0) {
      const discovered = this.repo.getAllDomains().length
        ? ConfigLoader.loadFromRepository(this.repo).domains
        : this.autoDiscoverDomains(projectRoot);
      const normalizedDomains: ValidatedSeptumConfig["domains"] = {};
      for (const [dName, dCfg] of Object.entries(discovered)) {
        normalizedDomains[dName] = {
          root: dCfg.root,
          description: dCfg.description,
          allowed_dependencies: dCfg.allowed_dependencies || [],
          forbidden_dependencies: dCfg.forbidden_dependencies || [],
          archetypes: dCfg.archetypes || {},
        };
      }
      effectiveConfig = { ...config, domains: normalizedDomains };
    }
    const updatedCount = refreshResolvedDependencyTargets(
      this.repo,
      projectRoot,
      effectiveConfig,
      {
        fullRefresh,
        updatedPaths,
      },
    );
    this.repo.runInTransaction(() => {
      this.repo.setMeta("resolved_targets_dirty", "");
      this.repo.setMeta("resolved_targets_ready", "1");
      this.repo.setMeta("resolved_targets_revision", RESOLVER_REVISION);
      if (updatedCount > 0) {
        this.repo.bumpWorkspaceRevision();
      }
    });
    return updatedCount;
  }

  public removeFile(
    path: string,
    reason?: "file_too_large" | "unsupported",
  ): void {
    this.repo.runInTransaction(() => {
      removeIndexedFile(this.repo, path);
      this.repo.clearVerticalSlices();
      updateFileDiagnostics(this.repo, path, reason);
      this.repo.setMeta("resolved_targets_dirty", "1");
      this.repo.bumpWorkspaceRevision();
    });
  }

  /**
   * JIT single-file ingestion: quickly verifies and updates a single file's AST,
   * symbols, and dependencies in SQLite if its mtime or content hash has changed.
   */
  public async ingestFile(
    targetFilePath: string,
    config: ValidatedSeptumConfig,
  ): Promise<boolean> {
    const projectRoot = this.customWorkspaceRoot || resolveWorkspaceRoot();
    try {
      this.assertDomainOwnership(config, projectRoot);
    } catch (error) {
      recordSyncFailure(this.repo, error);
      throw error;
    }
    return ingestSingleFile(
      this.repo,
      this.parserEngine,
      projectRoot,
      targetFilePath,
      config,
      (path, reason) => this.removeFile(path, reason),
    );
  }
}
