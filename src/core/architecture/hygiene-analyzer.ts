import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import * as ts from "typescript";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import { buildImportEvidence } from "../resolver/dependency-analysis.ts";
import type { ImportEvidence } from "../resolver/import-evidence.ts";
import { getLanguageCapability } from "../parser/language-registry.ts";
import {
  extractIdentifierSet,
  parseTreeRoot,
  walkTree,
  type AuditFileCache,
} from "./audit-cache.ts";
import { blankCommentsAndStrings } from "../parser/boundary-tracker.ts";
import {
  analyzeUnusedManifestDependencies,
  type UnusedManifestDependency,
} from "./manifest-hygiene.ts";
import {
  detectLaravelProject,
  hasLaravelGlobalExceptionHandler,
  isLaravelFrameworkEntrypoint,
} from "./framework-presets.ts";
import type { NavigationFile } from "../../types/index.ts";

interface DeadExportFinding {
  file: string;
  domain: string;
  line: number;
  symbol: string;
  kind: string;
}

interface BoundaryDriftFinding {
  file: string;
  domain: string;
  line: number;
  entrypoint: string;
  issue: "swallowed_error" | "missing_error_handling";
  reason: string;
}

interface RepeatedHeavyCallFinding {
  orchestrator: string;
  domain: string;
  heavy_call: string;
  callee_files: string[];
}

export interface HygieneAuditSummary {
  dead_exports_count: number;
  dead_exports_truncated?: boolean;
  boundary_drift_count: number;
  unused_manifest_dependencies_count: number;
  repeated_heavy_calls_count: number;
  dead_exports: DeadExportFinding[];
  boundary_drift: BoundaryDriftFinding[];
  unused_manifest_dependencies: UnusedManifestDependency[];
  repeated_heavy_calls: RepeatedHeavyCallFinding[];
}

const ENTRYPOINT_ARCHETYPES = new Set([
  "handler",
  "controller",
  "route",
  "cli",
  "migration",
  "test",
]);

const BOUNDARY_ARCHETYPES = new Set(["handler", "controller", "route"]);
const PACKAGE_SCOPED_LANGUAGES = new Set(["go", "java", "csharp", "php"]);
const IGNORED_EXPORT_NAMES = new Set([
  "main",
  "init",
  "default",
  "register",
  "bootstrap",
]);

interface BoundaryFunctionInspection {
  name: string;
  line: number;
  hasSwallowedError: boolean;
  hasErrorHandlingOrValidation: boolean;
}

function inspectTsBoundaryFunctions(
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): BoundaryFunctionInspection[] {
  const sf = cache
    ? cache.getTsSourceFile(filePath, content)
    : ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const results: BoundaryFunctionInspection[] = [];

  const analyzeBody = (name: string, line: number, body: ts.Node) => {
    let hasSwallowedError = false;
    let hasErrorHandlingOrValidation = false;

    const visit = (n: ts.Node) => {
      if (ts.isTryStatement(n)) {
        hasErrorHandlingOrValidation = true;
        if (n.catchClause && n.catchClause.block.statements.length === 0) {
          hasSwallowedError = true;
        }
      } else if (ts.isThrowStatement(n)) {
        hasErrorHandlingOrValidation = true;
      } else if (ts.isCallExpression(n)) {
        const text = n.expression.getText(sf);
        if (
          /\b(?:parse|safeParse|validate|assert|status|json|error|handleError)\b/i.test(
            text,
          )
        ) {
          hasErrorHandlingOrValidation = true;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(body);

    results.push({
      name,
      line,
      hasSwallowedError,
      hasErrorHandlingOrValidation,
    });
  };

  const walk = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.body && node.name) {
      const isExported = node.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.ExportKeyword,
      );
      if (isExported) {
        analyzeBody(
          node.name.text,
          sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          node.body,
        );
      }
    } else if (ts.isMethodDeclaration(node) && node.body) {
      analyzeBody(
        node.name.getText(sf),
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        node.body,
      );
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return results;
}

async function inspectTreeSitterBoundaryFunctions(
  langId: string,
  filePath: string,
  content: string,
  cache?: AuditFileCache,
): Promise<BoundaryFunctionInspection[]> {
  const results: BoundaryFunctionInspection[] = [];
  await parseTreeRoot(langId, filePath, content, cache, (root) => {
    walkTree(root, (node) => {
      const isFunc =
        node.type === "function_declaration" ||
        node.type === "method_declaration" ||
        node.type === "function_definition" ||
        node.type === "function_item";
      if (!isFunc) return;
      const body = node.childForFieldName("body");
      const name = node.childForFieldName("name")?.text.trim() ?? "";
      if (!body || !name || name.startsWith("_")) return;

      let hasSwallowedError = false;
      let hasErrorHandlingOrValidation = false;

      walkTree(body, (inner) => {
        if (inner.type === "catch_clause") {
          hasErrorHandlingOrValidation = true;
          const block =
            inner.childForFieldName("body") ??
            inner.namedChildren.find(
              (c) => c.type === "block" || c.type === "compound_statement",
            );
          if (block && block.namedChildren.length === 0) {
            hasSwallowedError = true;
          }
        } else if (inner.type === "except_clause") {
          hasErrorHandlingOrValidation = true;
          const block = inner.namedChildren.find((c) => c.type === "block");
          if (
            block &&
            block.namedChildren.length === 1 &&
            block.namedChildren[0]?.type === "pass_statement"
          ) {
            hasSwallowedError = true;
          }
        } else if (
          inner.type === "throw_statement" ||
          inner.type === "raise_statement" ||
          inner.type === "try_statement" ||
          inner.type === "try_expression"
        ) {
          hasErrorHandlingOrValidation = true;
        } else if (langId === "go" && inner.type === "if_statement") {
          const cond = inner.childForFieldName("condition")?.text ?? "";
          if (/\berr\s*!=\s*nil\b/.test(cond)) {
            hasErrorHandlingOrValidation = true;
          }
        } else if (langId === "php") {
          if (
            inner.type === "member_call_expression" ||
            inner.type === "scoped_call_expression"
          ) {
            if (
              /(?:->validate\s*\(|->validated\s*\(|Validator::make\s*\()/.test(
                inner.text,
              )
            ) {
              hasErrorHandlingOrValidation = true;
            }
          }
        }
      });

      results.push({
        name,
        line: node.startPosition.row + 1,
        hasSwallowedError,
        hasErrorHandlingOrValidation,
      });
    });
  });
  return results;
}

/**
 * Detect unreferenced exported top-level symbols (Dead Exports) and
 * boundary entrypoint error-handling inconsistencies (swallowed errors / missing error-handling drift).
 */
export async function analyzeDeadExportsAndBoundaryDrift(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  projectRoot: string,
  allFiles: readonly NavigationFile[],
  scopedFiles: readonly NavigationFile[],
  cache?: AuditFileCache,
  sharedEvidence?: ImportEvidence,
  options?: {
    includeManifestDeps?: boolean;
    deadExportsLimit?: number;
  },
): Promise<HygieneAuditSummary> {
  const fileInfoByPath = new Map<string, NavigationFile>();
  const filesByDir = new Map<string, string[]>();
  for (const f of allFiles) {
    fileInfoByPath.set(f.path, f);
    const dir = dirname(f.path);
    const list = filesByDir.get(dir) ?? [];
    list.push(f.path);
    filesByDir.set(dir, list);
  }

  const importersByTarget = new Map<string, Set<string>>();
  const evidence =
    sharedEvidence ?? buildImportEvidence(repo.dependencies, projectRoot);
  for (const edge of evidence.relationships) {
    for (const target of edge.resolution.targets) {
      for (const targetFile of target.files) {
        if (!targetFile || targetFile === edge.source.file) continue;
        let importers = importersByTarget.get(targetFile);
        if (!importers) {
          importers = new Set<string>();
          importersByTarget.set(targetFile, importers);
        }
        importers.add(edge.source.file);
      }
    }
  }

  const verticalSliceSymbols = new Set<string>();
  for (const vs of repo.getAllVerticalSlices()) {
    if (vs.action_name) verticalSliceSymbols.add(vs.action_name);
    if (vs.controller_class) verticalSliceSymbols.add(vs.controller_class);
  }

  const contentCache = new Map<string, string>();
  const readCached = (relPath: string): string | null => {
    if (cache) return cache.getContent(projectRoot, relPath);
    if (contentCache.has(relPath)) return contentCache.get(relPath)!;
    const absPath = resolve(projectRoot, relPath);
    if (!existsSync(absPath)) return null;
    try {
      const text = readFileSync(absPath, "utf-8");
      contentCache.set(relPath, text);
      return text;
    } catch {
      return null;
    }
  };

  const isLaravel = detectLaravelProject(projectRoot);
  const hasGlobalExceptionHandler =
    isLaravel && hasLaravelGlobalExceptionHandler(projectRoot);

  const scopedSet = new Set(scopedFiles.map((f) => f.path));
  const deadExports: DeadExportFinding[] = [];

  for (const sym of repo.getAllSymbolsWithFiles()) {
    if (sym.visibility !== "public" || sym.kind === "method") continue;
    if (!scopedSet.has(sym.file_path)) continue;
    const fileInfo = fileInfoByPath.get(sym.file_path);
    if (!fileInfo) continue;
    if (config.domains[fileInfo.domain]?.role === "composition_root") continue;
    if (isLaravel && isLaravelFrameworkEntrypoint(sym.file_path)) continue;
    if (
      fileInfo.domain === "types" ||
      ENTRYPOINT_ARCHETYPES.has(fileInfo.archetype)
    )
      continue;

    const leafName = sym.name.split(/::|\./).pop()?.trim() ?? sym.name;
    if (!leafName || IGNORED_EXPORT_NAMES.has(leafName)) continue;
    if (
      verticalSliceSymbols.has(leafName) ||
      verticalSliceSymbols.has(sym.name)
    )
      continue;

    const langId = getLanguageCapability(sym.file_path)?.id ?? "";
    const candidates = new Set<string>(
      importersByTarget.get(sym.file_path) ?? [],
    );
    if (PACKAGE_SCOPED_LANGUAGES.has(langId)) {
      for (const sibling of filesByDir.get(dirname(sym.file_path)) ?? []) {
        if (sibling !== sym.file_path) candidates.add(sibling);
      }
    }

    let isReferenced = false;
    for (const candidateFile of candidates) {
      const ids = cache
        ? cache.getIdentifierSet(projectRoot, candidateFile)
        : (() => {
            const text = readCached(candidateFile);
            return text ? extractIdentifierSet(text) : null;
          })();
      if (ids && ids.has(leafName)) {
        isReferenced = true;
        break;
      }
    }

    if (!isReferenced) {
      deadExports.push({
        file: sym.file_path,
        domain: fileInfo.domain,
        line: sym.line_start,
        symbol: sym.name,
        kind: sym.kind,
      });
    }
  }

  // Boundary Error-Handling Drift
  const boundaryFiles = scopedFiles.filter(
    (f) =>
      BOUNDARY_ARCHETYPES.has(f.archetype) &&
      config.domains[f.domain]?.role !== "composition_root",
  );

  const inspectedBoundaries: Array<{
    file: string;
    domain: string;
    fn: BoundaryFunctionInspection;
  }> = [];
  for (const file of boundaryFiles) {
    const langId = getLanguageCapability(file.path)?.id;
    if (!langId) continue;
    const content = readCached(file.path);
    if (!content) continue;

    let fns: BoundaryFunctionInspection[] = [];
    if (langId === "typescript" || langId === "javascript") {
      fns = inspectTsBoundaryFunctions(file.path, content, cache);
    } else if (
      ["go", "python", "rust", "java", "csharp", "php"].includes(langId)
    ) {
      fns = await inspectTreeSitterBoundaryFunctions(
        langId,
        file.path,
        content,
        cache,
      );
    }

    for (const fn of fns) {
      inspectedBoundaries.push({ file: file.path, domain: file.domain, fn });
    }
  }

  const handledCount = inspectedBoundaries.filter(
    (b) => b.fn.hasErrorHandlingOrValidation,
  ).length;
  const boundaryDrift: BoundaryDriftFinding[] = [];

  for (const item of inspectedBoundaries) {
    if (item.fn.hasSwallowedError) {
      boundaryDrift.push({
        file: item.file,
        domain: item.domain,
        line: item.fn.line,
        entrypoint: item.fn.name,
        issue: "swallowed_error",
        reason: `empty catch/except block swallows error inside boundary entrypoint '${item.fn.name}'`,
      });
    } else if (
      handledCount >= 2 &&
      !item.fn.hasErrorHandlingOrValidation &&
      !hasGlobalExceptionHandler
    ) {
      boundaryDrift.push({
        file: item.file,
        domain: item.domain,
        line: item.fn.line,
        entrypoint: item.fn.name,
        issue: "missing_error_handling",
        reason: `boundary entrypoint '${item.fn.name}' lacks try/catch, error checks, or input validation while ${handledCount} peer entrypoints enforce them`,
      });
    }
  }

  deadExports.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  boundaryDrift.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

  const unusedManifestDeps = analyzeUnusedManifestDependencies(
    repo,
    projectRoot,
    allFiles,
    { includeManifestDeps: options?.includeManifestDeps },
  );

  // Repeated Heavy Calls in Orchestrators
  const HEAVY_CALLS: ReadonlyArray<{
    name: string;
    callRx: RegExp;
    defRx: RegExp;
  }> = [
    {
      name: "readFileSync",
      callRx: /\breadFileSync\s*\(/,
      defRx: /\bfunction\s+readFileSync\b/,
    },
    {
      name: "parseWithTreeSitter",
      callRx: /\bparseWithTreeSitter\s*\(/,
      defRx: /\bfunction\s+parseWithTreeSitter\b/,
    },
    {
      name: "ts.createSourceFile",
      callRx: /\bcreateSourceFile\s*\(/,
      defRx: /\bfunction\s+createSourceFile\b/,
    },
    {
      name: "buildImportEvidence",
      callRx: /\bbuildImportEvidence\s*\(/,
      defRx: /\bfunction\s+buildImportEvidence\b/,
    },
    {
      name: "execSync",
      callRx: /\bexecSync\s*\(/,
      defRx: /\bfunction\s+execSync\b/,
    },
    {
      name: "spawnSync",
      callRx: /\bspawnSync\s*\(/,
      defRx: /\bfunction\s+spawnSync\b/,
    },
  ];

  const skipHeavyArchetypes = new Set<string>(["test", "migration", "config"]);
  const heavyCallsByFile = new Map<string, Set<string>>();
  for (const f of allFiles) {
    if (skipHeavyArchetypes.has(f.archetype)) continue;
    const raw = readCached(f.path);
    if (!raw) continue;
    const clean = blankCommentsAndStrings(raw);
    const hits = new Set<string>();
    for (const hc of HEAVY_CALLS) {
      if (hc.callRx.test(clean) && !hc.defRx.test(clean)) {
        hits.add(hc.name);
      }
    }
    if (hits.size > 0) {
      heavyCallsByFile.set(f.path, hits);
    }
  }

  const importedBySource = new Map<string, Set<string>>();
  for (const edge of evidence.relationships) {
    let set = importedBySource.get(edge.source.file);
    if (!set) {
      set = new Set<string>();
      importedBySource.set(edge.source.file, set);
    }
    for (const target of edge.resolution.targets) {
      for (const tf of target.files) {
        if (tf && tf !== edge.source.file) set.add(tf);
      }
    }
  }

  const skipOrchArchetypes = new Set<string>(["test", "cli"]);
  const repeatedHeavyCalls: RepeatedHeavyCallFinding[] = [];
  for (const orch of scopedFiles) {
    if (skipOrchArchetypes.has(orch.archetype)) continue;
    if (config.domains[orch.domain]?.role === "composition_root") continue;
    const callees = importedBySource.get(orch.path);
    if (!callees || callees.size < 2) continue;

    const orchHits = heavyCallsByFile.get(orch.path);
    const orchContent = readCached(orch.path) ?? "";
    const orchUsesCache = /\bAuditFileCache\b/.test(orchContent);

    const byHeavyCall = new Map<string, string[]>();
    for (const callee of callees) {
      const calleeHits = heavyCallsByFile.get(callee);
      if (!calleeHits) continue;
      for (const callName of calleeHits) {
        // Skip if orchestrator already hoists the call or shares an AuditFileCache
        if (orchHits?.has(callName)) continue;
        if (
          orchUsesCache &&
          (callName === "readFileSync" ||
            callName === "ts.createSourceFile" ||
            callName === "parseWithTreeSitter")
        ) {
          continue;
        }
        const list = byHeavyCall.get(callName) ?? [];
        list.push(callee);
        byHeavyCall.set(callName, list);
      }
    }

    for (const [heavyCall, calleeList] of byHeavyCall.entries()) {
      if (calleeList.length >= 2) {
        repeatedHeavyCalls.push({
          orchestrator: orch.path,
          domain: orch.domain,
          heavy_call: heavyCall,
          callee_files: calleeList.sort(),
        });
      }
    }
  }
  repeatedHeavyCalls.sort(
    (a, b) =>
      a.orchestrator.localeCompare(b.orchestrator) ||
      a.heavy_call.localeCompare(b.heavy_call),
  );

  const deadExportsLimit = options?.deadExportsLimit;
  const deadExportsTruncated =
    deadExportsLimit !== undefined && deadExports.length > deadExportsLimit;
  const returnedDeadExports = deadExportsTruncated
    ? deadExports.slice(0, deadExportsLimit)
    : deadExports;

  return {
    dead_exports_count: deadExports.length,
    ...(deadExportsTruncated ? { dead_exports_truncated: true } : {}),
    boundary_drift_count: boundaryDrift.length,
    unused_manifest_dependencies_count: unusedManifestDeps.length,
    repeated_heavy_calls_count: repeatedHeavyCalls.length,
    dead_exports: returnedDeadExports,
    boundary_drift: boundaryDrift,
    unused_manifest_dependencies: unusedManifestDeps,
    repeated_heavy_calls: repeatedHeavyCalls,
  };
}
