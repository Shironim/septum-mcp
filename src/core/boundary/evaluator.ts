import {
  buildImportEvidence,
  buildImportRelationships,
} from "../resolver/dependency-analysis.ts";
import type {
  ImportEvidence,
  IndexedDependency,
} from "../resolver/import-evidence.ts";
import { posix, resolve } from "node:path";
import { existsSync } from "node:fs";
import type {
  BoundaryViolation,
  DependencyQueryStore,
  DomainRecord,
  FileRecord,
  ImportResolution,
} from "../../types/index.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import { ConfigLoader } from "../config/loader.ts";
import { ModuleResolver } from "../resolver/module-resolver.ts";
import { ImportResolver } from "../resolver/import-resolver.ts";
import { matchesSimpleGlob } from "../parser/extractors/base.ts";
import { assertUniqueDomainRoots } from "../config/domain-ownership.ts";
import {
  findRepresentativeCycleInScc,
  findStronglyConnectedComponents,
  isTypeOnlyImport,
} from "../resolver/graph-analysis.ts";
import { evaluateDomainEdgePolicy } from "./policy.ts";
import {
  evaluateForbiddenLayerImport,
  evaluateIntraDomainLayerViolation,
  getEffectiveLayerRules,
} from "./layer-policy.ts";

const ALLOWED_ROOT_MANIFESTS = new Set([
  "package.json",
  "tsconfig.json",
  "jsconfig.json",
  "composer.json",
  "cargo.toml",
  "pyproject.toml",
  "go.mod",
  "deno.json",
  "deno.jsonc",
]);

function isAllowedRootManifestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    !normalized.includes("/") &&
    ALLOWED_ROOT_MANIFESTS.has(normalized.toLowerCase())
  );
}

const FILE_IMPORT_ATTRIBUTE_RE = /\bwith\s*\{\s*type\s*:\s*["']file["']\s*\}/;

function isAssetEmbedImport(statement?: string): boolean {
  return Boolean(statement && FILE_IMPORT_ATTRIBUTE_RE.test(statement));
}

const cycleCanonicalByViolation = new WeakMap<BoundaryViolation, string>();

export function getCanonicalCycleKey(
  violation: BoundaryViolation,
): string | undefined {
  return cycleCanonicalByViolation.get(violation);
}

function dependencyKey(
  file: string,
  line: number,
  target: string,
  statement: string,
): string {
  return `${file}\0${line}\0${target}\0${statement}`;
}

function indexedDependencyKey(dependency: IndexedDependency): string {
  return dependencyKey(
    dependency.source_file,
    dependency.line_number,
    dependency.target,
    dependency.statement,
  );
}

export interface BoundaryEvaluatorRepository {
  readonly dependencies: DependencyQueryStore;
  readonly files?: {
    getFileByPath?(
      path: string,
    ): Pick<FileRecord, "archetype"> | null | undefined;
  };
  getAllDomains?(): DomainRecord[];
  getAllFiles?(): FileRecord[];
  getAllSymbolsWithFiles?(): Array<{ name: string; file_path: string }>;
  getAllDependenciesWithDomains(): IndexedDependency[];
  getMeta?(key: string): string | null | undefined;
  getFileWithDomain?(
    path: string,
  ): { domain_name: string | null } | null | undefined;
  findSymbolWithDomain?(
    name: string,
  ): { domain_name: string | null } | null | undefined;
}

export interface BoundaryModuleResolver {
  getProjectRoot(): string;
  resolveImport(
    target: string,
    sourceFile: string,
    statement?: string,
  ): ImportResolution;
  resolveSourceDomain(
    filePath: string,
    config: ValidatedSeptumConfig,
  ): string | null;
  resolveTargetDomain(
    targetStatement: string,
    sourceFilePath: string | undefined,
    config: ValidatedSeptumConfig,
    statement?: string,
  ): string | null;
  resolveDomainFromEvidence(
    resolution: ImportResolution,
    config: ValidatedSeptumConfig,
  ): string | null;
}

export class BoundaryEvaluator {
  private repo?: BoundaryEvaluatorRepository;
  private resolver: BoundaryModuleResolver;

  constructor(
    repo?: BoundaryEvaluatorRepository,
    resolver?: BoundaryModuleResolver,
  ) {
    this.repo = repo;
    this.resolver = resolver ?? new ModuleResolver(process.cwd(), repo);
  }

  public getResolver(): BoundaryModuleResolver {
    return this.resolver;
  }

  public withResolver(resolver: BoundaryModuleResolver): BoundaryEvaluator {
    return new BoundaryEvaluator(this.repo, resolver);
  }

  public evaluate(
    filePath: string,
    proposedImports: string[] = [],
    config?: ValidatedSeptumConfig,
    snapshot?: ImportEvidence,
  ): BoundaryViolation[] {
    let activeConfig = config;
    if (!activeConfig) {
      const fromRepo = this.repo
        ? ConfigLoader.loadFromRepository(this.repo)
        : undefined;
      activeConfig =
        fromRepo && Object.keys(fromRepo.domains).length > 0
          ? fromRepo
          : ConfigLoader.load(undefined, this.resolver.getProjectRoot());
    }
    assertUniqueDomainRoots(
      activeConfig.domains,
      this.resolver.getProjectRoot(),
    );
    const violations: BoundaryViolation[] = [];

    if (proposedImports.length > 0) {
      violations.push(
        ...this.checkProposedChanges(filePath, proposedImports, activeConfig),
      );
      const sourceDomain = this.resolveSourceDomain(filePath, activeConfig);
      if (
        sourceDomain &&
        typeof this.repo?.getAllDependenciesWithDomains === "function"
      ) {
        // Resolutions from import-evidence (requires workspace_root meta) — optional, used for
        // richer cycle detection. Falls back to raw indexed deps when unavailable (e.g. in tests).
        const indexed = this.repo?.getMeta?.("workspace_root");
        const auditEvidence =
          snapshot ??
          (indexed && this.repo
            ? buildImportEvidence(
                this.repo.dependencies,
                this.resolver.getProjectRoot(),
              )
            : undefined);
        const evidence = indexed ? auditEvidence?.relationships : undefined;
        const resolutions =
          evidence &&
          new Map(
            evidence
              .filter((edge) => edge.freshness === "current")
              .map((edge) => [
                dependencyKey(
                  edge.source.file,
                  edge.source.line,
                  edge.resolution.source.target,
                  edge.source.statement,
                ),
                edge.resolution,
              ]),
          );

        const allDeps =
          auditEvidence?.dependencies ??
          this.repo.getAllDependenciesWithDomains();
        const existingDeps = allDeps.filter(
          (dep) => dep.source_file !== filePath,
        );
        const proposedDeps = proposedImports.map((statement) => ({
          source_file: filePath,
          source_domain: sourceDomain,
          line_number: 1,
          target: statement,
          statement,
          is_external: false,
        }));

        const detectedCycles = this.detectCircularDependencies(
          activeConfig,
          [...existingDeps, ...proposedDeps],
          new Set([filePath]),
          resolutions,
        );

        if (detectedCycles.length > 0) {
          // Baseline: detect cycles that already exist in the indexed graph, independent of
          // workspace_root / import-evidence so the tagging works even in in-memory test repos.
          const baselineCycles = this.detectCircularDependencies(
            activeConfig,
            allDeps,
            undefined, // no relevantFiles filter — capture all pre-existing cycles
            resolutions,
          );
          const canonicalKey = (v: BoundaryViolation): string =>
            cycleCanonicalByViolation.get(v) ?? v.message;
          const baselineCanonicals = new Set(baselineCycles.map(canonicalKey));
          const existingFileTargets = new Set(
            allDeps
              .filter((d) => d.source_file === filePath)
              .flatMap((d) => [d.target, d.statement]),
          );
          const newProposedTargets = new Set<string>();
          for (const dep of proposedDeps) {
            if (existingFileTargets.has(dep.statement)) continue;
            const resolved = this.resolver.resolveImport(
              dep.target,
              filePath,
              dep.statement,
            );
            if (resolved.status === "resolved") {
              for (const t of resolved.targets) {
                for (const targetFile of t.files) {
                  if (targetFile) {
                    newProposedTargets.add(
                      targetFile.replace(/\\/g, "/").replace(/^\.\//, ""),
                    );
                  }
                }
              }
            }
            newProposedTargets.add(dep.statement.replace(/\\/g, "/"));
          }

          for (const cycle of detectedCycles) {
            const key = canonicalKey(cycle);
            const addsNewEdgeToCycle =
              newProposedTargets.size > 0 &&
              [...newProposedTargets].some(
                (target) =>
                  target !== filePath &&
                  (cycle.message.includes(`${filePath} -> ${target}`) ||
                    key.includes(target)),
              );
            if (baselineCanonicals.has(key) && !addsNewEdgeToCycle) {
              cycle.pre_existing = true;
            }
            violations.push(cycle);
          }
        }
      }
    }

    return violations;
  }

  public auditCodebase(
    config: ValidatedSeptumConfig,
    snapshot?: ImportEvidence,
  ): BoundaryViolation[] {
    return this.auditCodebaseWithWarnings(config, snapshot).violations;
  }

  public auditCodebaseWithWarnings(
    config: ValidatedSeptumConfig,
    snapshot?: ImportEvidence,
  ): { violations: BoundaryViolation[]; warnings: BoundaryViolation[] } {
    assertUniqueDomainRoots(config.domains, this.resolver.getProjectRoot());
    const violations: BoundaryViolation[] = [];
    const warnings: BoundaryViolation[] = [];
    const indexed = this.repo?.getMeta?.("workspace_root");
    const auditEvidence =
      snapshot ??
      (indexed && this.repo
        ? buildImportEvidence(
            this.repo.dependencies,
            this.resolver.getProjectRoot(),
          )
        : undefined);
    const allDependencies =
      auditEvidence?.dependencies ??
      this.repo?.getAllDependenciesWithDomains() ??
      [];
    const evidence = indexed ? auditEvidence?.relationships : undefined;
    const resolutions =
      evidence &&
      new Map(
        evidence
          .filter((edge) => edge.freshness === "current")
          .map((edge) => [
            dependencyKey(
              edge.source.file,
              edge.source.line,
              edge.resolution.source.target,
              edge.source.statement,
            ),
            edge.resolution,
          ]),
      );

    const archetypeCache = new Map<string, string | undefined>();
    const getIndexedArchetype = (filePath: string): string | undefined => {
      if (archetypeCache.has(filePath)) return archetypeCache.get(filePath);
      const value = this.repo?.files?.getFileByPath?.(filePath)?.archetype;
      archetypeCache.set(filePath, value);
      return value;
    };

    for (const dep of allDependencies) {
      const resolution = resolutions?.get(indexedDependencyKey(dep));
      if (
        resolutions &&
        (resolution?.status !== "resolved" ||
          resolution.coverage === "conditional")
      ) {
        const layerRules = getEffectiveLayerRules(dep.source_domain, config);
        if (layerRules.length > 0) {
          const forbiddenLayerImport = evaluateForbiddenLayerImport({
            sourceFile: dep.source_file,
            sourceDomain: dep.source_domain,
            line: dep.line_number,
            target: dep.target,
            rules: layerRules,
            domainArchetypes: config.domains[dep.source_domain]?.archetypes,
            indexedSourceArchetype: getIndexedArchetype(dep.source_file),
          });
          if (forbiddenLayerImport) violations.push(forbiddenLayerImport);
        }
        continue;
      }
      const evaluation = this.evaluateDependencyRuleWithWarning({
        sourceFile: dep.source_file,
        sourceDomain: dep.source_domain,
        line: dep.line_number,
        target: dep.target,
        statement: dep.statement,
        config,
        mode: "audit",
        resolution,
      });
      if (evaluation.violation) violations.push(evaluation.violation);
      if (evaluation.warning) warnings.push(evaluation.warning);
    }

    const currentDependencies = resolutions
      ? allDependencies.filter((dep) =>
          resolutions.has(indexedDependencyKey(dep)),
        )
      : allDependencies;
    violations.push(
      ...this.detectCircularDependencies(
        config,
        currentDependencies,
        undefined,
        resolutions,
      ),
    );

    return { violations, warnings };
  }

  public detectCircularDependencies(
    config: ValidatedSeptumConfig,
    preloadedDeps?: IndexedDependency[],
    relevantFiles?: ReadonlySet<string>,
    resolutions?: ReadonlyMap<string, ImportResolution>,
  ): BoundaryViolation[] {
    assertUniqueDomainRoots(config.domains, this.resolver.getProjectRoot());
    const violations: BoundaryViolation[] = [];
    let allDependencies =
      preloadedDeps ?? this.repo?.getAllDependenciesWithDomains() ?? [];
    if (!preloadedDeps && this.repo?.getMeta?.("workspace_root")) {
      const current = buildImportRelationships(
        this.repo.dependencies,
        this.resolver.getProjectRoot(),
      );
      const currentEdgeKeys = new Set<string>();
      for (const edge of current) {
        if (edge.freshness === "current") {
          currentEdgeKeys.add(`${edge.source.file}\0${edge.source.line}`);
        }
      }
      allDependencies = allDependencies.filter((dep) =>
        currentEdgeKeys.has(`${dep.source_file}\0${dep.line_number}`),
      );
    }

    // Prepare file lookup maps for internal file-to-file resolution
    const fileByNormPath = new Map<string, string>();
    const fileByNoExtPath = new Map<string, string>();

    const registerKnownFile = (rawPath: string) => {
      const norm = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
      fileByNormPath.set(norm.toLowerCase(), rawPath);
      const noExt = norm.replace(/\.[^/.]+$/, "").toLowerCase();
      fileByNoExtPath.set(noExt, rawPath);
      if (noExt.endsWith("/index")) {
        fileByNoExtPath.set(noExt.slice(0, -"/index".length), rawPath);
      }
    };

    if (typeof this.repo?.getAllFiles === "function") {
      for (const f of this.repo.getAllFiles()) {
        registerKnownFile(f.path);
      }
    }
    for (const d of allDependencies) {
      registerKnownFile(d.source_file);
    }

    const resolveTargetFile = (
      sourceFile: string,
      rawTarget: string,
      statement?: string,
    ): string | null => {
      if (
        this.repo?.getMeta?.("workspace_root") ||
        existsSync(resolve(this.resolver.getProjectRoot(), sourceFile))
      ) {
        const result = this.resolver.resolveImport(
          rawTarget,
          sourceFile,
          statement,
        );
        const files = result.targets.flatMap((target) => target.files);
        return result.status === "resolved" &&
          result.coverage !== "conditional" &&
          files.length === 1
          ? files[0]!
          : null;
      }
      const cleaned = rawTarget
        .trim()
        .replace(/^['"]|['"]$/g, "")
        .replace(/\\/g, "/");
      if (!cleaned) return null;

      if (cleaned.startsWith(".")) {
        const srcDir = posix.dirname(sourceFile.replace(/\\/g, "/"));
        const joined = posix
          .normalize(posix.join(srcDir, cleaned))
          .replace(/^\.\//, "");
        const lowerJoined = joined.toLowerCase();
        const exact =
          fileByNormPath.get(lowerJoined) ??
          fileByNoExtPath.get(lowerJoined.replace(/\.[^/.]+$/, ""));
        if (exact) return exact;
      }

      const aliasClean = cleaned.replace(/^@\//, "src/").replace(/^\.\//, "");
      const lowerAlias = aliasClean.toLowerCase();
      const byAlias =
        fileByNormPath.get(lowerAlias) ??
        fileByNoExtPath.get(lowerAlias.replace(/\.[^/.]+$/, ""));
      if (byAlias) return byAlias;

      return null;
    };

    type EdgeMeta = {
      files: Set<string>;
      file: string;
      line: number;
      source_domain: string;
      target_domain: string;
      target: string;
    };

    const fileGraph = new Map<string, Map<string, EdgeMeta>>();
    const domainGraph = new Map<string, Map<string, EdgeMeta>>();

    const indexedWorkspaceRoot = this.repo?.getMeta?.("workspace_root");
    const batchImportResolver = indexedWorkspaceRoot
      ? new ImportResolver(
          this.resolver.getProjectRoot(),
          this.repo?.getAllDomains?.().map((domain) => domain.root_path) ?? [],
          { batchCache: true },
        )
      : undefined;

    const ignorePatterns = config.settings?.ignore_patterns ?? [];
    const isIgnoredForCycle = (file: string): boolean =>
      ignorePatterns.some((pattern) => matchesSimpleGlob(file, pattern));

    for (const dep of allDependencies) {
      const resolution =
        resolutions?.get(indexedDependencyKey(dep)) ??
        (batchImportResolver
          ? batchImportResolver.resolve(
              dep.target,
              dep.source_file,
              dep.statement,
            )
          : undefined);
      if (resolution) {
        if (
          resolution.status !== "resolved" ||
          resolution.coverage === "conditional"
        )
          continue;
      } else if (dep.is_external) continue;

      const targetDomain = resolution
        ? this.resolver.resolveDomainFromEvidence(resolution, config)
        : this.resolveTargetDomain(
            dep.target,
            config,
            dep.source_file,
            dep.statement,
          );

      // 1. Domain-to-domain edge (exclude virtual/top-level aggregator "root" domain and type-only imports)
      if (
        targetDomain &&
        targetDomain !== dep.source_domain &&
        dep.source_domain !== "root" &&
        targetDomain !== "root" &&
        !isTypeOnlyImport(dep.statement)
      ) {
        let outMap = domainGraph.get(dep.source_domain);
        if (!outMap) {
          outMap = new Map();
          domainGraph.set(dep.source_domain, outMap);
        }
        if (!outMap.has(targetDomain)) {
          outMap.set(targetDomain, {
            files: new Set([dep.source_file]),
            file: dep.source_file,
            line: dep.line_number,
            source_domain: dep.source_domain,
            target_domain: targetDomain,
            target: dep.target,
          });
        }
        outMap.get(targetDomain)!.files.add(dep.source_file);
      }

      // 2. File-to-file edge (type-only imports are erased at compile time and do not create runtime cycles)
      if (isTypeOnlyImport(dep.statement)) {
        continue;
      }

      const targetFiles = resolution?.targets.flatMap((target) => target.files);
      const targetFile = targetFiles
        ? targetFiles.length === 1
          ? targetFiles[0]
          : null
        : resolveTargetFile(dep.source_file, dep.target, dep.statement);
      if (
        targetFile &&
        targetFile !== dep.source_file &&
        !isIgnoredForCycle(dep.source_file) &&
        !isIgnoredForCycle(targetFile)
      ) {
        let outMap = fileGraph.get(dep.source_file);
        if (!outMap) {
          outMap = new Map();
          fileGraph.set(dep.source_file, outMap);
        }
        if (!outMap.has(targetFile)) {
          outMap.set(targetFile, {
            files: new Set([dep.source_file]),
            file: dep.source_file,
            line: dep.line_number,
            source_domain: dep.source_domain,
            target_domain: targetDomain ?? dep.source_domain,
            target: dep.target,
          });
        }
      }
    }

    const findCycles = (
      graph: Map<string, Map<string, EdgeMeta>>,
      kindLabel: "file" | "domain",
    ) => {
      const adjacency = new Map<string, Set<string>>();
      for (const [node, neighbors] of graph.entries()) {
        adjacency.set(node, new Set(neighbors.keys()));
      }

      const sccs = findStronglyConnectedComponents(adjacency);
      for (const scc of sccs) {
        if (kindLabel === "file") {
          const dirs = new Set(
            scc.map((file) => posix.dirname(file.replace(/\\/g, "/"))),
          );
          const hasBarrelIndex = scc.some((file) =>
            /(?:^|\/)index\.(?:[cm]?[jt]sx?)$/i.test(file.replace(/\\/g, "/")),
          );
          if (dirs.size === 1 && hasBarrelIndex) {
            continue;
          }
        }
        const sccSet = new Set(scc);
        let fallbackEdge: EdgeMeta | undefined;
        let touchesRelevant = !relevantFiles;
        let preferredStart: string | undefined;

        for (const source of scc) {
          const neighbors = graph.get(source);
          if (!neighbors) continue;
          for (const [target, edge] of neighbors.entries()) {
            if (!sccSet.has(target)) continue;
            if (!fallbackEdge) fallbackEdge = edge;
            if (
              relevantFiles &&
              [...edge.files].some((file) => relevantFiles.has(file))
            ) {
              touchesRelevant = true;
              if (!preferredStart) {
                preferredStart = source;
              }
            }
          }
        }

        if (!touchesRelevant || !fallbackEdge) continue;

        const cycleNodes = findRepresentativeCycleInScc(
          scc,
          adjacency,
          preferredStart,
        );
        const firstEdge =
          (cycleNodes.length >= 2
            ? graph.get(cycleNodes[0]!)?.get(cycleNodes[1]!)
            : undefined) ?? fallbackEdge;
        const cycleDisplay = [...cycleNodes, cycleNodes[0]].join(" -> ");
        const sccSummary =
          scc.length > cycleNodes.length
            ? ` (SCC of ${scc.length} ${kindLabel}s: ${scc.slice(0, 8).join(", ")}${scc.length > 8 ? ", ..." : ""})`
            : "";
        const violation: BoundaryViolation = {
          file: firstEdge.file,
          line: firstEdge.line,
          source_domain: firstEdge.source_domain,
          target_domain: firstEdge.target_domain,
          imported_target: firstEdge.target,
          rule: "circular_dependency",
          message: `Circular ${kindLabel} dependency detected: ${cycleDisplay}${sccSummary}.`,
        };
        cycleCanonicalByViolation.set(violation, [...scc].sort().join(","));
        violations.push(violation);
      }
    };

    findCycles(fileGraph, "file");
    findCycles(domainGraph, "domain");

    return violations;
  }

  public checkProposedChanges(
    sourceFilePath: string,
    proposedImports: string[],
    config: ValidatedSeptumConfig,
    importStatements?: string[],
    precomputedResolutions?: ReadonlyArray<ImportResolution | undefined>,
  ): BoundaryViolation[] {
    const violations: BoundaryViolation[] = [];
    const sourceDomain = this.resolveSourceDomain(sourceFilePath, config);

    if (!sourceDomain) {
      violations.push({
        file: sourceFilePath,
        line: 1,
        source_domain: "unmapped",
        target_domain: "unknown",
        imported_target: "",
        rule: "unmapped_domain",
        message: `File '${sourceFilePath}' does not belong to any declared bounded context. Boundary integrity cannot be enforced.`,
      });
      return violations;
    }

    for (const [index, statement] of proposedImports.entries()) {
      const violation = this.evaluateDependencyRule({
        sourceFile: sourceFilePath,
        sourceDomain,
        line: 1,
        target: statement,
        statement: importStatements?.[index],
        config,
        mode: "proposal",
        resolution: precomputedResolutions?.[index],
      });
      if (violation) violations.push(violation);
    }

    return violations;
  }

  private evaluateDependencyRule(params: {
    sourceFile: string;
    sourceDomain: string;
    line: number;
    target: string;
    statement?: string;
    config: ValidatedSeptumConfig;
    mode: "audit" | "proposal";
    resolution?: ImportResolution;
  }): BoundaryViolation | null {
    return this.evaluateDependencyRuleWithWarning(params).violation;
  }

  public evaluateDependencyRuleWithWarning(params: {
    sourceFile: string;
    sourceDomain: string;
    line: number;
    target: string;
    statement?: string;
    config: ValidatedSeptumConfig;
    mode: "audit" | "proposal";
    resolution?: ImportResolution;
  }): {
    violation: BoundaryViolation | null;
    warning: BoundaryViolation | null;
  } {
    const {
      sourceFile,
      sourceDomain,
      line,
      target,
      statement,
      config,
      mode,
      resolution: evidence,
    } = params;
    const sourceDomainConfig = config.domains[sourceDomain];
    if (!sourceDomainConfig) return { violation: null, warning: null };

    const targetDomain = evidence
      ? this.resolver.resolveDomainFromEvidence(evidence, config)
      : this.resolveTargetDomain(target, config, sourceFile, statement);
    const layerRules = getEffectiveLayerRules(sourceDomain, config);
    if (layerRules.length > 0) {
      const forbiddenLayerImport = evaluateForbiddenLayerImport({
        sourceFile,
        sourceDomain,
        targetDomain: targetDomain ?? undefined,
        line,
        target,
        rules: layerRules,
        domainArchetypes: sourceDomainConfig.archetypes,
        indexedSourceArchetype:
          this.repo?.files?.getFileByPath?.(sourceFile)?.archetype,
      });
      if (forbiddenLayerImport) {
        return { violation: forbiddenLayerImport, warning: null };
      }
    }

    if (!targetDomain) {
      if (
        config.settings.enforcement === "strict" &&
        (this.repo?.getMeta?.("workspace_root") ||
          existsSync(resolve(this.resolver.getProjectRoot(), sourceFile)))
      ) {
        const resolution =
          evidence ??
          this.resolver.resolveImport(target, sourceFile, statement);
        const fileTargets = resolution.targets.flatMap((t) =>
          t.kind === "file" ? t.files : [],
        );
        if (
          resolution.status === "resolved" &&
          resolution.coverage !== "conditional" &&
          fileTargets.length > 0 &&
          !isAssetEmbedImport(statement) &&
          !fileTargets.every(isAllowedRootManifestFile)
        ) {
          return {
            violation: {
              file: sourceFile,
              line,
              source_domain: sourceDomain,
              target_domain: "unmapped",
              imported_target: target,
              rule: "unmapped_domain",
              message: `Unmapped internal target: '${target}' resolves inside the workspace outside any declared bounded context.`,
            },
            warning: null,
          };
        }
      }
      return { violation: null, warning: null };
    }

    if (targetDomain === sourceDomain) {
      if (layerRules.length > 0) {
        const resolution =
          evidence ??
          this.resolver.resolveImport(target, sourceFile, statement);
        const layerViolation = evaluateIntraDomainLayerViolation({
          sourceFile,
          sourceDomain,
          line,
          target,
          rules: layerRules,
          resolution,
          domainArchetypes: sourceDomainConfig.archetypes,
          getIndexedArchetype: (p) =>
            this.repo?.files?.getFileByPath?.(p)?.archetype,
        });
        if (layerViolation) {
          return { violation: layerViolation, warning: null };
        }
      }
      return { violation: null, warning: null };
    }

    const policy = evaluateDomainEdgePolicy(sourceDomain, targetDomain, config);
    if (policy.policy_status === "allowed") {
      return { violation: null, warning: null };
    }

    if (policy.rule === "forbidden_dependency") {
      return {
        violation: {
          file: sourceFile,
          line,
          source_domain: sourceDomain,
          target_domain: targetDomain,
          imported_target: target,
          rule: "forbidden_dependency",
          message:
            mode === "proposal"
              ? `Illegal import blocked: Domain '${sourceDomain}' is strictly forbidden from importing domain '${targetDomain}'.`
              : `Forbidden cross-domain dependency detected: '${sourceDomain}' is strictly prohibited from importing domain '${targetDomain}'.`,
        },
        warning: null,
      };
    }

    if (
      policy.policy_status === "forbidden" &&
      policy.rule === "disallowed_dependency"
    ) {
      return {
        violation: {
          file: sourceFile,
          line,
          source_domain: sourceDomain,
          target_domain: targetDomain,
          imported_target: target,
          rule: "disallowed_dependency",
          message:
            mode === "proposal"
              ? `Unlisted domain dependency: '${targetDomain}' must be explicitly added to allowed_dependencies before domain '${sourceDomain}' can import it.`
              : `Disallowed dependency: '${targetDomain}' is not declared in allowed_dependencies for domain '${sourceDomain}'.`,
        },
        warning: null,
      };
    }

    if (
      policy.policy_status === "unconfigured" &&
      policy.rule === "disallowed_dependency"
    ) {
      return {
        violation: null,
        warning: {
          file: sourceFile,
          line,
          source_domain: sourceDomain,
          target_domain: targetDomain,
          imported_target: target,
          rule: "disallowed_dependency",
          message: `Unlisted dependency warning (warn mode): '${targetDomain}' is not declared in allowed_dependencies for domain '${sourceDomain}'.`,
        },
      };
    }

    return { violation: null, warning: null };
  }

  public resolveSourceDomain(
    filePath: string,
    config: ValidatedSeptumConfig,
  ): string | null {
    return this.resolver.resolveSourceDomain(filePath, config);
  }

  public resolveTargetDomain(
    targetStatement: string,
    config: ValidatedSeptumConfig,
    sourceFilePath?: string,
    statement?: string,
  ): string | null {
    return this.resolver.resolveTargetDomain(
      targetStatement,
      sourceFilePath,
      config,
      statement,
    );
  }
}
