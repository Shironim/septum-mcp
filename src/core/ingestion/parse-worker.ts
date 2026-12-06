import type { ArchetypeKind, ParsedFileAST } from "../../types/index.ts";
import { ASTParserEngine } from "../parser/tree-sitter.ts";

export interface ParseWorkerInputItem {
  index: number;
  fullPath: string;
  relPath: string;
  content: string;
  archetype: ArchetypeKind;
}

export interface ParseWorkerResultItem {
  index: number;
  fullPath: string;
  relPath: string;
  ast: ParsedFileAST;
}

export type ParseWorkerInbound = {
  type: "chunk";
  chunkId: number;
  items: ParseWorkerInputItem[];
};

export type ParseWorkerOutbound =
  | { type: "ready" }
  | { type: "chunkResult"; chunkId: number; results: ParseWorkerResultItem[] }
  | { type: "error"; chunkId?: number; message: string };

declare const self: Worker;

const engine = new ASTParserEngine();

self.onmessage = async (event: MessageEvent<ParseWorkerInbound>) => {
  const msg = event.data;
  if (msg.type !== "chunk") return;
  try {
    const results: ParseWorkerResultItem[] = new Array(msg.items.length);
    for (let i = 0; i < msg.items.length; i++) {
      const item = msg.items[i]!;
      try {
        const ast = await engine.parseFile(item.fullPath, item.content);
        results[i] = {
          index: item.index,
          fullPath: item.fullPath,
          relPath: item.relPath,
          ast,
        };
      } catch (err) {
        results[i] = {
          index: item.index,
          fullPath: item.fullPath,
          relPath: item.relPath,
          ast: {
            status: "degraded",
            extraction: { method: "fallback", coverage: "partial" },
            diagnostics: [
              {
                code: "parse_failed",
                message: err instanceof Error ? err.message : String(err),
              },
            ],
            symbols: [],
            dependencies: [],
          },
        };
      }
    }
    self.postMessage({
      type: "chunkResult",
      chunkId: msg.chunkId,
      results,
    } satisfies ParseWorkerOutbound);
  } catch (err) {
    self.postMessage({
      type: "error",
      chunkId: msg.chunkId,
      message: err instanceof Error ? err.message : String(err),
    } satisfies ParseWorkerOutbound);
  }
};

self.postMessage({ type: "ready" } satisfies ParseWorkerOutbound);
