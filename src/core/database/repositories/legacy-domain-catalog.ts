import type { Database } from "bun:sqlite";
import type {
  DomainCatalogResponse,
  DomainRecord,
  FileRecord,
  SymbolKind,
  SymbolRecord,
} from "../../../types/index.ts";
import { buildDomainFileConnections } from "../../resolver/dependency-analysis.ts";
import { symbolReference } from "../../resolver/symbol-reference.ts";
import { DependencyRepository } from "./dependency.repository.ts";

const CONTAINER_KINDS = new Set<SymbolKind>([
  "class",
  "interface",
  "trait",
  "struct",
  "enum",
]);

/**
 * @deprecated Legacy declaration-catalog assembly kept only for backwards compatibility.
 * Use buildNavigation() + septum_symbol(action: 'locate') instead; scheduled for removal in v0.7.0.
 */
export function buildLegacyDomainCatalog(
  db: Database,
  domain: DomainRecord,
  archetypeFilter?: string,
  options?: { detailLevel?: "compact" | "full"; fileFilter?: string; workspaceRoot?: string },
): DomainCatalogResponse {
  const detailLevel = options?.detailLevel ?? "compact";
  const fileFilter = options?.fileFilter?.trim();

  const allowedDeps: string[] = JSON.parse(domain.allowed_deps_json || "[]");
  const forbiddenDeps: string[] = JSON.parse(domain.forbidden_deps_json || "[]");

  let filesQuery = "SELECT * FROM files WHERE domain_id = ?";
  const params: [number, string?] = [domain.id];

  if (archetypeFilter) {
    filesQuery += " AND archetype = ?";
    params.push(archetypeFilter);
  }
  filesQuery += " ORDER BY path ASC";

  const allDomainFiles = db.query<FileRecord, any>(filesQuery).all(...params);
  const totalFiles = allDomainFiles.length;

  const files = fileFilter
    ? allDomainFiles.filter((f) =>
        f.path.replace(/\\/g, "/").toLowerCase().includes(fileFilter.replace(/\\/g, "/").toLowerCase()),
      )
    : allDomainFiles;

  const catalogFiles: DomainCatalogResponse["files"] = [];

  const symbolsByFileId = new Map<number, SymbolRecord[]>();
  for (const f of files) {
    symbolsByFileId.set(f.id, []);
  }

  if (files.length > 0) {
    const allDomainSymbols = db
      .query<SymbolRecord, [number]>(
        `SELECT s.* FROM symbols s
         JOIN files f ON s.file_id = f.id
         WHERE f.domain_id = ?
         ORDER BY s.file_id ASC, s.line_start ASC`,
      )
      .all(domain.id);

    for (const sym of allDomainSymbols) {
      const list = symbolsByFileId.get(sym.file_id);
      if (list) {
        list.push(sym);
      }
    }
  }

  const depRepo = new DependencyRepository(db);
  const connectionsByPath = buildDomainFileConnections(depRepo, domain.id, options?.workspaceRoot);

  for (const file of files) {
    const symbols = symbolsByFileId.get(file.id) ?? [];

    const symbolMap = new Map<
      string,
      {
        name: string;
        kind: SymbolKind;
        lineSpan: string;
        properties: string[];
        methods: string[];
        signatures: string[];
      }
    >();

    for (const sym of symbols) {
      const lineSpan = `${sym.line_start}-${sym.line_end}`;
      if (CONTAINER_KINDS.has(sym.kind)) {
        if (!symbolMap.has(sym.name)) {
          symbolMap.set(sym.name, {
            name: sym.name,
            kind: sym.kind,
            lineSpan,
            properties: [],
            methods: [],
            signatures: [sym.signature],
          });
        }
      } else if (sym.kind === "method" || sym.kind === "property") {
        let targetContainer:
          | {
              name: string;
              kind: SymbolKind;
              lineSpan: string;
              properties: string[];
              methods: string[];
              signatures: string[];
            }
          | undefined;

        if (sym.name.includes("::")) {
          const containerName = sym.name.split("::")[0];
          const candidate = containerName !== undefined ? symbolMap.get(containerName) : undefined;
          if (candidate && CONTAINER_KINDS.has(candidate.kind)) {
            targetContainer = candidate;
          }
        }

        if (targetContainer) {
          if (sym.kind === "method") {
            targetContainer.methods.push(sym.signature);
          } else {
            targetContainer.properties.push(sym.signature);
          }
        } else {
          symbolMap.set(sym.name, {
            name: sym.name,
            kind: sym.kind,
            lineSpan,
            properties: sym.kind === "property" ? [sym.signature] : [],
            methods: [],
            signatures: [sym.signature],
          });
        }
      } else {
        if (
          detailLevel === "compact" &&
          (sym.kind === "variable" || sym.kind === "constant") &&
          sym.visibility === "private"
        ) {
          continue;
        }
        symbolMap.set(sym.name, {
          name: sym.name,
          kind: sym.kind,
          lineSpan,
          properties: [],
          methods: [],
          signatures: [sym.signature],
        });
      }
    }

    const rawConn = connectionsByPath.get(file.path);
    const fileConnections = {
      imports_from: rawConn?.imports_from ?? [],
      imported_by_count: rawConn?.imported_by_count ?? 0,
    };

    const allMappedSymbols = Array.from(symbolMap.values());
    const isCompact = detailLevel === "compact";
    const MAX_COMPACT_SYMBOLS = 25;
    const symbolsToDisplay = isCompact && allMappedSymbols.length > MAX_COMPACT_SYMBOLS
      ? allMappedSymbols.slice(0, MAX_COMPACT_SYMBOLS)
      : allMappedSymbols;
    const symbolsOmitted = isCompact && allMappedSymbols.length > MAX_COMPACT_SYMBOLS
      ? allMappedSymbols.length - MAX_COMPACT_SYMBOLS
      : undefined;

    catalogFiles.push({
      ...(detailLevel === "full"
        ? { declarations: symbols.map((sym) => symbolReference({ ...sym, file_path: file.path, indexed_content_hash: file.content_hash })) }
        : {}),
      path: file.path,
      archetype: file.archetype,
      line_count: file.line_count,
      connections: fileConnections,
      ...(symbolsOmitted !== undefined ? { symbols_omitted: symbolsOmitted } : {}),
      symbols: symbolsToDisplay.map((s) => {
        if (detailLevel === "compact") {
          return {
            name: s.name,
            kind: s.kind,
            line_span: s.lineSpan,
            methods_count: s.methods.length > 0 ? s.methods.length : undefined,
            properties_count: s.properties.length > 0 ? s.properties.length : undefined,
          };
        }
        return {
          name: s.name,
          kind: s.kind,
          line_span: s.lineSpan,
          methods_count: s.methods.length > 0 ? s.methods.length : undefined,
          properties_count: s.properties.length > 0 ? s.properties.length : undefined,
          properties: s.properties.length > 0 ? s.properties : undefined,
          methods: s.methods.length > 0 ? s.methods : undefined,
          signatures: s.signatures.length > 0 ? s.signatures : undefined,
        };
      }),
    });
  }

  return {
    domain: domain.name,
    root: domain.root_path,
    detail_level: detailLevel,
    total_files: totalFiles,
    showing_files: catalogFiles.length,
    allowed_dependencies: allowedDeps,
    forbidden_dependencies: forbiddenDeps,
    files: catalogFiles,
    agent_hint:
      detailLevel === "compact"
        ? "Compact declaration catalog. Use septum_symbol({ action: 'context', query: symbol, file_path: '<path>' }) for declaration details. septum_map provides navigation rather than member inventories."
        : undefined,
  };
}
