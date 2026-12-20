import { buildImportRelationships } from "../resolver/dependency-analysis.ts";
import { buildSymbolDetails } from "./symbol-details.ts";
import { dirname, resolve } from "node:path";
import type { SeptumRepository } from "../database/repository.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SymbolCandidate } from "../../types/index.ts";
import { computeContentHash } from "../ingestion/hasher.ts";
import { assertPathContained } from "../resolver/path-resolver.ts";
import { readSourceFile } from "../resources/source-files.ts";
import {
  pageContext,
  response,
  type ContextItem,
  type SourceItem,
} from "./context-page.ts";
import type { ContextQuery } from "./context.ts";
import { getLanguageAdapter } from "../parser/language-ports.ts";
import { indexLineOffsets, sliceSourceLines } from "./source-slice-io.ts";

const UNIVERSAL_CONTEXT_POLICY = "referenced-universal-declarations/v1";

const BASE_CALL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "return",
  "try",
  "catch",
  "finally",
  "do",
  "break",
  "continue",
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function retrieveUniversalContext(
  repo: SeptumRepository,
  _config: ValidatedSeptumConfig,
  query: ContextQuery,
  target: SymbolCandidate,
  workspaceRoot: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const root = resolve(workspaceRoot);
  const budget = query.max_bytes ?? 16384;
  const maxDepth = query.max_depth ?? 2;

  const targetFile = repo.getFileByPath(target.file_path);
  if (!targetFile) {
    return response({
      status: "file_not_indexed",
      message: `File '${target.file_path}' is not indexed.`,
    });
  }

  const queryId = computeContentHash(
    JSON.stringify({
      root,
      target: target.name,
      file_path: target.file_path,
      policy: UNIVERSAL_CONTEXT_POLICY,
      budget,
    }),
  );
  let cursor:
    | {
        query: string;
        snapshot: string;
        offset: number;
        source_offset?: number;
      }
    | undefined;
  if (query.continuation) {
    try {
      cursor = JSON.parse(
        Buffer.from(query.continuation, "base64url").toString("utf8"),
      );
      if (
        !cursor ||
        cursor.query !== queryId ||
        typeof cursor.snapshot !== "string" ||
        !Number.isSafeInteger(cursor.offset) ||
        cursor.offset < 0 ||
        (cursor.source_offset !== undefined &&
          (!Number.isSafeInteger(cursor.source_offset) ||
            cursor.source_offset < 0))
      ) {
        throw new Error("invalid");
      }
    } catch {
      return response({
        status: "invalid_continuation",
        message:
          "Continuation must match the target, workspace, policy and budget; restart retrieval.",
      });
    }
  }

  let targetSource: string;
  try {
    assertPathContained(target.file_path, root, "Universal context");
    targetSource = readSourceFile(resolve(root, target.file_path));
  } catch {
    return response({
      status: "source_unavailable",
      message: `Could not read source file '${target.file_path}'.`,
    });
  }

  const currentHash = computeContentHash(targetSource);
  if (currentHash !== targetFile.content_hash) {
    return response({
      status: "stale_reference",
      message: `File '${target.file_path}' has changed on disk since last indexed. Run 'septum sync'.`,
    });
  }

  const targetText = sliceSourceLines(
    targetSource,
    target.line_start,
    target.line_end,
  );

  const items: ContextItem[] = [];
  const emittedKeys = new Set<string>();

  const targetKey = `${target.file_path}:${target.line_start}-${target.line_end}`;
  emittedKeys.add(targetKey);

  // 1. Target implementation
  const targetItem: SourceItem = {
    kind: "source",
    selection_role: "implementation",
    depth: 0,
    name: target.name,
    reason: "target_implementation",
    source: {
      file_path: target.file_path,
      indexed_content_hash: targetFile.content_hash,
      start_line: target.line_start,
      end_line: target.line_end,
      text: targetText,
    },
  };
  items.push(targetItem);

  // 2. Import relationships from target file
  const fileRels = buildImportRelationships(
    repo.dependencies,
    root,
    target.file_path,
  );
  for (const edge of fileRels) {
    if (
      edge.source.line >= target.line_start &&
      edge.source.line <= target.line_end
    ) {
      items.push({
        kind: "relationship",
        reason: "target_file_import",
        relationship: edge,
      });
    }
  }

  // 3. Bounded BFS expansion of outbound calls (import- and package-aware) up to maxDepth.
  if (maxDepth > 0) {
    const MAX_UNIVERSAL_ITEMS = 32;
    const MAX_INTERFACE_IMPLS = 2;
    const sourceCache = new Map<string, string>();
    const hashCache = new Map<string, string>();
    sourceCache.set(target.file_path, targetSource);
    hashCache.set(target.file_path, currentHash);
    const readCachedSource = (
      filePath: string,
    ): { text: string; hash: string } | null => {
      const cached = sourceCache.get(filePath);
      if (cached !== undefined) {
        return { text: cached, hash: hashCache.get(filePath)! };
      }
      assertPathContained(filePath, root, "Universal context");
      const text = readSourceFile(resolve(root, filePath));
      const hash = computeContentHash(text);
      sourceCache.set(filePath, text);
      hashCache.set(filePath, hash);
      return { text, hash };
    };

    const callKeywordsCache = new Map<string, Set<string>>();
    const getCallKeywords = (filePath: string): Set<string> => {
      const adapter = getLanguageAdapter(filePath);
      const cacheKey = adapter?.id ?? "__default__";
      const cached = callKeywordsCache.get(cacheKey);
      if (cached) return cached;
      const merged = new Set(BASE_CALL_KEYWORDS);
      for (const kw of adapter?.callKeywords ?? []) merged.add(kw);
      callKeywordsCache.set(cacheKey, merged);
      return merged;
    };

    const maybeEmitInterfaceImplementations = (
      sym: {
        name: string;
        kind: string;
        signature?: string | null;
        file_path: string;
      },
      depth: number,
      importedFiles: Set<string>,
    ) => {
      if (items.length >= MAX_UNIVERSAL_ITEMS) return;
      const adapter = getLanguageAdapter(sym.file_path);
      const isIface =
        sym.kind === "interface" ||
        sym.kind === "trait" ||
        Boolean(adapter?.isInterfaceSymbol?.(sym.kind, sym.signature));
      if (!isIface) return;

      const escaped = escapeRegExp(sym.name);
      const implPattern = new RegExp(
        `\\b(?:implements|extends)\\b[^{;]*\\b${escaped}\\b|\\bimpl\\s+(?:[\\w:]+::)?${escaped}\\s+for\\b|:\\s*(?:public\\s+)?(?:[\\w.]+\\.)?${escaped}\\b|\\(\\s*(?:[\\w.]+\\.)?${escaped}\\s*(?:,|\\))`,
      );
      const allSyms = repo.symbols.getAllSymbolsWithFiles();
      const symDir = dirname(sym.file_path);
      const matches = allSyms
        .filter((candidate) => {
          if (candidate.name === sym.name) return false;
          if (!candidate.file_path || !candidate.signature) return false;
          if (candidate.kind === "interface" || candidate.kind === "trait") {
            return false;
          }
          return implPattern.test(candidate.signature);
        })
        .sort((a, b) => {
          const rank = (filePath: string) => {
            if (filePath === sym.file_path) return 0;
            if (dirname(filePath) === symDir) return 1;
            if (importedFiles.has(filePath)) return 2;
            return 3;
          };
          return rank(a.file_path ?? "") - rank(b.file_path ?? "");
        })
        .slice(0, MAX_INTERFACE_IMPLS);

      for (const impl of matches) {
        if (items.length >= MAX_UNIVERSAL_ITEMS) break;
        const implPath = impl.file_path ?? "";
        const key = `${implPath}:${impl.line_start}-${impl.line_end}`;
        if (emittedKeys.has(key)) continue;
        emittedKeys.add(key);
        try {
          const resFile = repo.getFileByPath(implPath);
          if (!resFile) continue;
          const cachedRes = readCachedSource(implPath);
          if (!cachedRes || cachedRes.hash !== resFile.content_hash) continue;
          const text = sliceSourceLines(
            cachedRes.text,
            impl.line_start,
            impl.line_end,
          );
          items.push({
            kind: "source",
            selection_role: "implementation",
            depth: depth + 1,
            name: impl.name,
            reason: "interface_implementation",
            source: {
              file_path: implPath,
              indexed_content_hash: resFile.content_hash,
              start_line: impl.line_start,
              end_line: impl.line_end,
              text,
            },
          });
        } catch {
          // Graceful degradation if implementation source is unreadable.
        }
      }
    };

    const importedFilesByPath = new Map<string, Set<string>>();
    const getImportedFiles = (filePath: string): Set<string> => {
      const cached = importedFilesByPath.get(filePath);
      if (cached) return cached;
      const set = new Set<string>();
      const rels =
        filePath === target.file_path
          ? fileRels
          : buildImportRelationships(repo.dependencies, root, filePath);
      for (const edge of rels) {
        if (edge.resolution.status !== "resolved") continue;
        for (const t of edge.resolution.targets) {
          for (const targetPath of t.files) {
            if (targetPath) set.add(targetPath);
          }
        }
      }
      importedFilesByPath.set(filePath, set);
      return set;
    };

    const queue: Array<{
      name: string;
      filePath: string;
      depth: number;
    }> = [{ name: target.name, filePath: target.file_path, depth: 0 }];
    const expandedSymbols = new Set<string>([
      `${target.file_path}:${target.name}`,
    ]);

    // Emit concrete implementations immediately when the target itself is an interface/trait.
    maybeEmitInterfaceImplementations(
      target,
      0,
      getImportedFiles(target.file_path),
    );

    while (queue.length > 0 && items.length < MAX_UNIVERSAL_ITEMS) {
      signal?.throwIfAborted();
      const current = queue.shift()!;
      if (current.depth >= maxDepth) continue;

      const details = buildSymbolDetails(repo, current.name, {
        filePath: current.filePath,
        workspaceRoot: root,
      });
      const callNames = new Set<string>(details?.outbound_calls ?? []);
      // Also capture direct/package-local calls in the symbol's source slice that
      // single-file heuristics in buildSymbolDetails may omit (e.g. Go sibling files,
      // Python self.method(), PHP $this->method(), Rust Self::method()/mod::fn()).
      const currentSym = repo
        .findSymbolsByName(current.name, { domain: query.domain })
        .find((c) => c.file_path === current.filePath);
      if (currentSym) {
        try {
          const cachedCur = readCachedSource(current.filePath);
          if (!cachedCur) continue;
          const curSlice = sliceSourceLines(
            cachedCur.text,
            currentSym.line_start,
            currentSym.line_end,
          );
          const callKeywords = getCallKeywords(current.filePath);
          for (const m of curSlice.matchAll(
            /(?:\$this->|this->|(?:self|cls|this|static|Self)(?:\.|::))?([A-Za-z_][A-Za-z0-9_]*)\s*\(/g,
          )) {
            const name = m[1];
            if (name && name !== current.name && !callKeywords.has(name)) {
              callNames.add(name);
            }
          }
        } catch {
          // Ignore unreadable slices; keep outbound_calls from buildSymbolDetails.
        }
      }
      if (callNames.size === 0) continue;

      const importedFiles = getImportedFiles(current.filePath);
      const currentDir = dirname(current.filePath);

      for (const callName of callNames) {
        if (items.length >= MAX_UNIVERSAL_ITEMS) break;
        // Support qualified calls like "store.Query", "Store::Query", or "$this->query".
        const unqualifiedName = callName.includes("::")
          ? (callName.split("::").pop() ?? callName)
          : callName.includes("->")
            ? (callName.split("->").pop() ?? callName)
            : callName.includes(".")
              ? (callName.split(".").pop() ?? callName)
              : callName;
        const candidates = repo.findSymbolsByName(unqualifiedName, {
          domain: query.domain,
        });
        if (candidates.length === 0) continue;

        const sameFile = candidates.find(
          (c) => c.file_path === current.filePath,
        );
        const samePackage = candidates.find(
          (c) => dirname(c.file_path) === currentDir,
        );
        const imported = candidates.find((c) => importedFiles.has(c.file_path));
        const resolved = sameFile ?? samePackage ?? imported;
        if (!resolved) continue;

        const key = `${resolved.file_path}:${resolved.line_start}-${resolved.line_end}`;
        if (emittedKeys.has(key)) continue;
        emittedKeys.add(key);

        try {
          const resFile = repo.getFileByPath(resolved.file_path);
          if (!resFile) continue;
          const cachedRes = readCachedSource(resolved.file_path);
          if (!cachedRes || cachedRes.hash !== resFile.content_hash) continue;

          const offsets = indexLineOffsets(cachedRes.text);
          const sIdx =
            offsets.lineStarts[Math.max(0, resolved.line_start - 1)] ?? 0;
          const eIdx =
            offsets.lineEnds[
              Math.min(offsets.lineEnds.length - 1, resolved.line_end - 1)
            ] ?? cachedRes.text.length;
          const text = cachedRes.text.slice(sIdx, eIdx);

          const nextDepth = current.depth + 1;
          items.push({
            kind: "source",
            selection_role: "implementation",
            depth: nextDepth,
            name: resolved.name,
            reason:
              resolved.file_path === current.filePath
                ? "local_dependency"
                : "direct_import_declaration",
            source: {
              file_path: resolved.file_path,
              indexed_content_hash: resFile.content_hash,
              start_line: resolved.line_start,
              end_line: resolved.line_end,
              text,
            },
          });

          const symKey = `${resolved.file_path}:${resolved.name}`;
          if (nextDepth < maxDepth && !expandedSymbols.has(symKey)) {
            expandedSymbols.add(symKey);
            queue.push({
              name: resolved.name,
              filePath: resolved.file_path,
              depth: nextDepth,
            });
          }
        } catch {
          // Graceful degradation if dependency source is unreadable
        }
      }
    }
  }

  if (
    cursor &&
    (cursor.snapshot !== currentHash || cursor.offset >= items.length)
  ) {
    return response({
      status: "stale_continuation",
      message:
        "Input/index identity changed or the page is invalid; restart retrieval.",
    });
  }

  return pageContext({
    items,
    start: cursor?.offset ?? 0,
    sourceOffset: cursor?.source_offset ?? 0,
    budget,
    incomplete: false,
    base: {
      policy: UNIVERSAL_CONTEXT_POLICY,
      query_id: queryId,
      snapshot_id: currentHash,
      target: target.name,
      file_path: target.file_path,
    },
    accounting: {
      omitted_by_capacity: 0,
      unexpanded_dependency_files: 0,
    },
  });
}
