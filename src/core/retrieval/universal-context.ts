import { buildImportRelationships } from "../resolver/dependency-analysis.ts";
import { buildSymbolDetails } from "./symbol-details.ts";
import { resolve } from "node:path";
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
import { indexLineOffsets, sliceSourceLines } from "./source-slice-io.ts";

const UNIVERSAL_CONTEXT_POLICY = "referenced-universal-declarations/v1";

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
  const budget = query.budget_bytes ?? 65536;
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

  // 3. Inspect direct outbound calls & symbol dependencies if maxDepth > 0
  if (maxDepth > 0) {
    const details = buildSymbolDetails(repo, target.name, {
      filePath: target.file_path,
      workspaceRoot: root,
    });

    const calls = details?.outbound_calls ?? [];
    for (const callName of calls) {
      if (items.length >= 32) break;
      const candidates = repo.findSymbolsByName(callName, {
        domain: query.domain,
      });
      const resolved =
        candidates.find((c) => c.file_path === target.file_path) ??
        candidates[0];
      if (resolved) {
        const key = `${resolved.file_path}:${resolved.line_start}-${resolved.line_end}`;
        if (emittedKeys.has(key)) continue;
        emittedKeys.add(key);

        try {
          const resFile = repo.getFileByPath(resolved.file_path);
          if (!resFile) continue;
          const resSource = readSourceFile(resolve(root, resolved.file_path));
          if (computeContentHash(resSource) !== resFile.content_hash) continue;

          const offsets = indexLineOffsets(resSource);
          const sIdx =
            offsets.lineStarts[Math.max(0, resolved.line_start - 1)] ?? 0;
          const eIdx =
            offsets.lineEnds[
              Math.min(offsets.lineEnds.length - 1, resolved.line_end - 1)
            ] ?? resSource.length;
          const text = resSource.slice(sIdx, eIdx);

          items.push({
            kind: "source",
            selection_role: "implementation",
            depth: 1,
            name: resolved.name,
            reason:
              resolved.file_path === target.file_path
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
