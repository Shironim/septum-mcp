import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import { getLanguageCapability } from "../parser/language-registry.ts";
import type { NavigationFile } from "../../types/index.ts";
import { analyzeFileLcom, type LcomFinding } from "./lcom-analyzer.ts";
import type { AuditFileCache } from "./audit-cache.ts";

const DEFAULT_BLOATED_LINES_BY_LANGUAGE: Record<string, number> = {
  java: 600,
  csharp: 600,
  go: 550,
  rust: 550,
  php: 500,
  typescript: 450,
  javascript: 450,
  python: 350,
};

function resolveBloatedLineThreshold(
  filePath: string,
  config: ValidatedSeptumConfig,
): number {
  const thresholds = config.settings.architecture_thresholds;
  const langId = getLanguageCapability(filePath)?.id;
  if (
    langId &&
    thresholds?.bloated_file_lines_by_language?.[langId] !== undefined
  ) {
    return thresholds.bloated_file_lines_by_language[langId];
  }
  if (thresholds?.bloated_file_lines !== undefined) {
    return thresholds.bloated_file_lines;
  }
  if (langId && DEFAULT_BLOATED_LINES_BY_LANGUAGE[langId] !== undefined) {
    return DEFAULT_BLOATED_LINES_BY_LANGUAGE[langId];
  }
  return 450;
}

type SubsystemKind =
  | "database_persistence"
  | "transport_io"
  | "filesystem_os"
  | "parsing_ast"
  | "telemetry_audit";

interface CohesionFinding {
  file: string;
  domain: string;
  archetype: string;
  line_count: number;
  subsystems_touched: SubsystemKind[];
  distinct_imports: number;
  exported_symbols: number;
  reason: string;
}

export interface CohesionAuditSummary {
  files_evaluated: number;
  mixed_responsibility_count: number;
  low_cohesion_classes: number;
  findings: CohesionFinding[];
  lcom_findings: LcomFinding[];
}

const SUBSYSTEM_PATTERNS: ReadonlyArray<{
  kind: SubsystemKind;
  pattern: RegExp;
}> = [
  {
    kind: "database_persistence",
    pattern:
      /(?:^|[/.\\-])(database|db|sqlite|sql|pgx|gorm|prisma|drizzle|typeorm|repository|repositories|repo|migration)(?:[/.\\-]|$)/i,
  },
  {
    kind: "transport_io",
    pattern:
      /(?:^|[/.\\-])(http|https|echo|gin|fiber|express|fastify|hono|mcp|router|handler|controller|response|request|server|transport)(?:[/.\\-]|$)/i,
  },
  {
    kind: "filesystem_os",
    pattern:
      /^(?:node:)?(?:fs|fs\/promises|os|child_process)$|(?:^|[/.\\-])(os|filepath|ioutil)(?:[/.\\-]|$)/i,
  },
  {
    kind: "parsing_ast",
    pattern:
      /(?:^|[/.\\-])(tree-sitter|typescript|ast|parser|extractor|lexer)(?:[/.\\-]|$)/i,
  },
  {
    kind: "telemetry_audit",
    pattern:
      /(?:^|[/.\\-])(telemetry|audit|logger|logging|otel|prometheus|metrics)(?:[/.\\-]|$)/i,
  },
];

function classifySubsystems(targets: ReadonlyArray<string>): SubsystemKind[] {
  const found = new Set<SubsystemKind>();
  for (const target of targets) {
    for (const { kind, pattern } of SUBSYSTEM_PATTERNS) {
      if (pattern.test(target)) {
        found.add(kind);
      }
    }
  }
  return [...found].sort();
}

/**
 * Detect mixed-responsibility and bloated files from indexed imports,
 * line counts, and exported symbol counts.
 */
export async function analyzeFileCohesion(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  projectRoot: string,
  files: readonly NavigationFile[],
  cache?: AuditFileCache,
): Promise<CohesionAuditSummary> {
  const fileMetaByPath = new Map<string, { line_count: number }>();
  for (const f of repo.getAllFiles()) {
    fileMetaByPath.set(f.path, { line_count: f.line_count });
  }

  const importsByFile = new Map<string, Set<string>>();
  for (const dep of repo.getAllDependenciesWithDomains()) {
    let set = importsByFile.get(dep.source_file);
    if (!set) {
      set = new Set<string>();
      importsByFile.set(dep.source_file, set);
    }
    set.add(dep.target);
  }

  const exportedSymbolsByFile = new Map<string, number>();
  for (const sym of repo.getAllSymbolsWithFiles()) {
    if (sym.visibility === "public") {
      exportedSymbolsByFile.set(
        sym.file_path,
        (exportedSymbolsByFile.get(sym.file_path) ?? 0) + 1,
      );
    }
  }

  const findings: CohesionFinding[] = [];
  const lcomFindings: LcomFinding[] = [];
  let filesEvaluated = 0;

  const thresholds = config.settings.architecture_thresholds;
  const minMixedSubsystems = thresholds?.mixed_responsibility_subsystems ?? 3;
  const minLcomStatefulMethods = thresholds?.lcom_min_stateful_methods ?? 4;

  for (const file of files) {
    const domainCfg = config.domains[file.domain];
    if (domainCfg?.role === "composition_root") continue;

    filesEvaluated++;
    const lineCount = fileMetaByPath.get(file.path)?.line_count ?? 0;
    const targets = [...(importsByFile.get(file.path) ?? [])];
    const subsystems = classifySubsystems(targets);
    const exportedCount = exportedSymbolsByFile.get(file.path) ?? 0;
    const bloatedThreshold = resolveBloatedLineThreshold(file.path, config);

    const reasons: string[] = [];
    if (subsystems.length >= minMixedSubsystems) {
      reasons.push(
        `touches ${subsystems.length} subsystems (${subsystems.join(", ")})`,
      );
    }
    if (
      lineCount >= bloatedThreshold &&
      (subsystems.length >= 2 || exportedCount >= 12 || targets.length >= 15)
    ) {
      reasons.push(
        `bloated file (${lineCount} lines >= ${bloatedThreshold}, ${targets.length} imports, ${exportedCount} exports)`,
      );
    }

    if (reasons.length > 0) {
      findings.push({
        file: file.path,
        domain: file.domain,
        archetype: file.archetype,
        line_count: lineCount,
        subsystems_touched: subsystems,
        distinct_imports: targets.length,
        exported_symbols: exportedCount,
        reason: reasons.join("; "),
      });
    }

    if (cache) {
      const content = cache.getContent(projectRoot, file.path);
      if (content !== null) {
        const fileLcom = await analyzeFileLcom(
          file.path,
          file.domain,
          content,
          minLcomStatefulMethods,
          cache,
        );
        lcomFindings.push(...fileLcom);
      }
    } else {
      const absPath = resolve(projectRoot, file.path);
      if (existsSync(absPath)) {
        try {
          const content = readFileSync(absPath, "utf-8");
          const fileLcom = await analyzeFileLcom(
            file.path,
            file.domain,
            content,
            minLcomStatefulMethods,
          );
          lcomFindings.push(...fileLcom);
        } catch {
          // Ignore unreadable files during LCOM inspection
        }
      }
    }
  }

  findings.sort(
    (a, b) =>
      b.subsystems_touched.length - a.subsystems_touched.length ||
      b.line_count - a.line_count ||
      a.file.localeCompare(b.file),
  );
  lcomFindings.sort(
    (a, b) =>
      b.lcom_components - a.lcom_components ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );

  return {
    files_evaluated: filesEvaluated,
    mixed_responsibility_count: findings.length,
    low_cohesion_classes: lcomFindings.length,
    findings,
    lcom_findings: lcomFindings,
  };
}
