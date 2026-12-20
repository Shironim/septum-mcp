import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getLanguageAdapter } from "../parser/language-ports.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import { buildImportEvidence } from "../resolver/dependency-analysis.ts";
import type { ImportEvidence } from "../resolver/import-evidence.ts";
import type { NavigationFile } from "../../types/index.ts";
import { type AuditFileCache, extractIdentifierSet } from "./audit-cache.ts";
import {
  detectLaravelProject,
  isLaravelFrameworkEntrypoint,
} from "./framework-presets.ts";

interface LeakySignatureFinding {
  file: string;
  domain: string;
  archetype: string;
  line: number;
  symbol: string;
  leaked_type: string;
  category: "infra_leak" | "transport_leak";
}

interface DeepImportFinding {
  file: string;
  domain: string;
  line: number;
  target_file: string;
  target_domain: string;
  reason: string;
}

interface DomainPublicSurfaceMetric {
  domain: string;
  total_public_symbols: number;
  cross_domain_used_symbols: number;
  public_surface_ratio: number;
  over_exposed: boolean;
}

export interface ContractAuditSummary {
  leaky_signatures: LeakySignatureFinding[];
  deep_imports: DeepImportFinding[];
  public_surface: DomainPublicSurfaceMetric[];
  over_exposed_domains: number;
}

const SKIP_SIGNATURE_ARCHETYPES = new Set([
  "handler",
  "controller",
  "route",
  "server",
  "cli",
  "repository",
  "adapter",
  "provider",
  "migration",
]);

const INFRA_SIGNATURE_PATTERN =
  /\b(pgx\.(?:Tx|Row|Rows|Conn)|pgxpool\.Pool|sql\.(?:DB|Tx|Row|Rows|Null\w+)|gorm\.DB|PrismaClient|EntityManager|better-sqlite3|bun:sqlite|sqlite3\.(?:Connection|Cursor|Row)|sqlalchemy\.(?:orm\.)?Session|psycopg2?\.\w+|asyncpg\.(?:Connection|Pool)|sqlx::(?:PgPool|SqlitePool|Pool|Transaction)|diesel::\w*Connection|rusqlite::Connection|java\.sql\.\w+|ResultSet|PreparedStatement|DbContext|SqlConnection|IDbConnection|JdbcTemplate|PDOStatement|PDO|Illuminate\\Database\\\w+)\b/;
const TRANSPORT_SIGNATURE_PATTERN =
  /\b(http\.(?:Request|ResponseWriter)|echo\.Context|gin\.Context|fiber\.Ctx|express\.(?:Request|Response)|NextRequest|NextResponse|FastifyRequest|FastifyReply|fastapi\.(?:Request|Response|WebSocket)|starlette\.\w+\.(?:Request|Response)|flask\.Request|django\.http\.(?:HttpRequest|HttpResponse)|actix_web::(?:HttpRequest|HttpResponse)|axum::extract::\w+|warp::\w+|HttpServletRequest|HttpServletResponse|HttpContext|IActionResult|ActionResult|Illuminate\\Http\\Request|Symfony\\Component\\HttpFoundation\\(?:Request|Response))\b/;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

const DEEP_INTERNAL_PATH_PATTERN =
  /(?:^|\/)(internal|impl|private|repositories)\//i;

/**
 * Detect leaky infra/transport types in public/interface signatures of inner layers,
 * and cross-domain deep imports into internal/repository subdirectories.
 */
export function analyzeContractEncapsulation(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  projectRoot: string,
  files: readonly NavigationFile[],
  sharedEvidence?: ImportEvidence,
  cache?: AuditFileCache,
): ContractAuditSummary {
  const fileInfoByPath = new Map<string, NavigationFile>();
  for (const f of files) {
    fileInfoByPath.set(f.path, f);
  }

  const leakySignatures: LeakySignatureFinding[] = [];
  for (const sym of repo.getAllSymbolsWithFiles()) {
    const fileInfo = fileInfoByPath.get(sym.file_path);
    if (!fileInfo) continue;
    if (config.domains[fileInfo.domain]?.role === "composition_root") continue;
    if (SKIP_SIGNATURE_ARCHETYPES.has(fileInfo.archetype)) continue;
    if (sym.visibility !== "public" && sym.kind !== "interface") continue;
    if (!sym.signature) continue;

    const infraMatch = sym.signature.match(INFRA_SIGNATURE_PATTERN);
    if (infraMatch) {
      leakySignatures.push({
        file: sym.file_path,
        domain: fileInfo.domain,
        archetype: fileInfo.archetype,
        line: sym.line_start,
        symbol: sym.name,
        leaked_type: infraMatch[1] ?? infraMatch[0],
        category: "infra_leak",
      });
    }

    const transportMatch = sym.signature.match(TRANSPORT_SIGNATURE_PATTERN);
    const isExemptTransport =
      getLanguageAdapter(sym.file_path)?.isExemptTransportLeak?.(
        sym.name,
        sym.file_path,
      ) ?? false;
    if (transportMatch && !isExemptTransport) {
      leakySignatures.push({
        file: sym.file_path,
        domain: fileInfo.domain,
        archetype: fileInfo.archetype,
        line: sym.line_start,
        symbol: sym.name,
        leaked_type: transportMatch[1] ?? transportMatch[0],
        category: "transport_leak",
      });
    }
  }

  const deepImports: DeepImportFinding[] = [];
  const seenDeep = new Set<string>();
  const crossDomainImportersByTargetFile = new Map<string, Set<string>>();
  const evidence =
    sharedEvidence ?? buildImportEvidence(repo.dependencies, projectRoot);

  for (const edge of evidence.relationships) {
    const sourceInfo = fileInfoByPath.get(edge.source.file);
    if (!sourceInfo) continue;

    for (const target of edge.resolution.targets) {
      for (const targetFile of target.files) {
        if (!targetFile) continue;
        const targetInfo = fileInfoByPath.get(targetFile);
        if (!targetInfo) continue;
        if (sourceInfo.domain === targetInfo.domain) continue;

        let importers = crossDomainImportersByTargetFile.get(targetFile);
        if (!importers) {
          importers = new Set<string>();
          crossDomainImportersByTargetFile.set(targetFile, importers);
        }
        importers.add(edge.source.file);

        if (config.domains[sourceInfo.domain]?.role === "composition_root")
          continue;
        if (targetInfo.domain === "types") continue;

        const internalMatch = targetFile.match(DEEP_INTERNAL_PATH_PATTERN);
        if (!internalMatch) continue;

        const key = `${edge.source.file}:${edge.source.line}:${targetFile}`;
        if (seenDeep.has(key)) continue;
        seenDeep.add(key);

        deepImports.push({
          file: edge.source.file,
          domain: sourceInfo.domain,
          line: edge.source.line,
          target_file: targetFile,
          target_domain: targetInfo.domain,
          reason: `cross-domain import reaches into internal segment '${internalMatch[1]}/'`,
        });
      }
    }
  }

  // Public Surface Ratio per domain (excluding composition roots and types)
  const localContentCache = new Map<string, string | null>();
  const readCached = (relPath: string): string | null => {
    if (cache) return cache.getContent(projectRoot, relPath);
    if (localContentCache.has(relPath)) return localContentCache.get(relPath)!;
    const absPath = resolve(projectRoot, relPath);
    if (!existsSync(absPath)) {
      localContentCache.set(relPath, null);
      return null;
    }
    try {
      const text = readFileSync(absPath, "utf-8");
      localContentCache.set(relPath, text);
      return text;
    } catch {
      localContentCache.set(relPath, null);
      return null;
    }
  };

  const isLaravel = detectLaravelProject(projectRoot);
  const publicTotals = new Map<string, number>();
  const publicUsedCrossDomain = new Map<string, number>();

  for (const sym of repo.getAllSymbolsWithFiles()) {
    if (sym.visibility !== "public" || sym.kind === "method") continue;
    const fileInfo = fileInfoByPath.get(sym.file_path);
    if (!fileInfo) continue;
    if (config.domains[fileInfo.domain]?.role === "composition_root") continue;
    if (fileInfo.domain === "types") continue;
    if (isLaravel && isLaravelFrameworkEntrypoint(sym.file_path)) continue;

    publicTotals.set(
      fileInfo.domain,
      (publicTotals.get(fileInfo.domain) ?? 0) + 1,
    );
    const importers = crossDomainImportersByTargetFile.get(sym.file_path);
    if (!importers || importers.size === 0) continue;

    const leafName = sym.name.split(/::|\./).pop()?.trim() ?? sym.name;
    if (!leafName) continue;
    let usedCrossDomain = false;
    for (const importerFile of importers) {
      const ids = cache
        ? cache.getIdentifierSet(projectRoot, importerFile)
        : (() => {
            const text = readCached(importerFile);
            return text ? extractIdentifierSet(text) : null;
          })();
      if (ids && ids.has(leafName)) {
        usedCrossDomain = true;
        break;
      }
    }
    if (usedCrossDomain) {
      publicUsedCrossDomain.set(
        fileInfo.domain,
        (publicUsedCrossDomain.get(fileInfo.domain) ?? 0) + 1,
      );
    }
  }

  const publicSurface: DomainPublicSurfaceMetric[] = [...publicTotals.entries()]
    .map(([domain, totalPublic]) => {
      const usedCount = publicUsedCrossDomain.get(domain) ?? 0;
      const ratio = totalPublic > 0 ? round2(usedCount / totalPublic) : 1;
      const overExposed = totalPublic >= 5 && ratio < 0.3;
      return {
        domain,
        total_public_symbols: totalPublic,
        cross_domain_used_symbols: usedCount,
        public_surface_ratio: ratio,
        over_exposed: overExposed,
      };
    })
    .sort(
      (a, b) =>
        a.public_surface_ratio - b.public_surface_ratio ||
        a.domain.localeCompare(b.domain),
    );

  leakySignatures.sort(
    (a, b) => a.file.localeCompare(b.file) || a.line - b.line,
  );
  deepImports.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

  return {
    leaky_signatures: leakySignatures,
    deep_imports: deepImports,
    public_surface: publicSurface,
    over_exposed_domains: publicSurface.filter((p) => p.over_exposed).length,
  };
}
