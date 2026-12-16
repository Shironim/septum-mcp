import { existsSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { fileURLToPath } from "node:url";
import type {
  ParseWorkerInbound,
  ParseWorkerInputItem,
  ParseWorkerOutbound,
  ParseWorkerResultItem,
} from "./parse-worker.ts";

export const DEFAULT_PARALLEL_PARSE_THRESHOLD = 200;
const WORKER_CHUNK_SIZE = 64;
const MAX_WORKERS = 4;

export interface ParallelParseOptions {
  items: ParseWorkerInputItem[];
  maxWorkers?: number;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
}

export interface ParallelParseResult {
  results: ParseWorkerResultItem[];
  workersUsed: number;
}

function resolveWorkerScriptUrl(): URL | null {
  const candidates = [
    "./parse-worker.ts",
    "./parse-worker.js",
    "./core/ingestion/parse-worker.js",
  ];
  for (const rel of candidates) {
    try {
      const url = new URL(rel, import.meta.url);
      if (url.protocol === "file:" && existsSync(fileURLToPath(url))) {
        return url;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

function getCpuCount(): number {
  try {
    if (typeof availableParallelism === "function")
      return availableParallelism();
  } catch {
    // fallback
  }
  return Math.max(1, cpus().length);
}

/**
 * Executes Tree-sitter AST parsing in parallel across a bounded Bun Worker pool.
 * Returns null if multi-core workers are unavailable, allowing seamless main-thread fallback.
 */
export async function parseFilesInWorkerPool(
  options: ParallelParseOptions,
): Promise<ParallelParseResult | null> {
  const { items, signal, onProgress } = options;
  if (items.length === 0 || typeof Worker === "undefined") return null;
  if (process.env.SEPTUM_DISABLE_WORKERS === "1") return null;
  signal?.throwIfAborted();

  const cpuCount = getCpuCount();
  if (cpuCount <= 1) return null;

  const workerUrl = resolveWorkerScriptUrl();
  if (!workerUrl) return null;

  const cap = options.maxWorkers ?? MAX_WORKERS;
  const workerCount = Math.max(
    1,
    Math.min(cpuCount - 1, cap, Math.ceil(items.length / 32)),
  );
  if (workerCount <= 1) return null;

  const chunkSize = Math.max(
    16,
    Math.min(WORKER_CHUNK_SIZE, Math.ceil(items.length / (workerCount * 3))),
  );
  const chunks: ParseWorkerInputItem[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }

  const results: ParseWorkerResultItem[] = new Array(items.length);
  let completedFiles = 0;
  let completedChunks = 0;
  let nextChunkIdx = 0;

  const workers: Worker[] = [];
  try {
    for (let i = 0; i < workerCount; i++) {
      workers.push(new Worker(workerUrl.href, { type: "module" }));
    }
  } catch {
    for (const w of workers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    return null;
  }

  const terminateAll = () => {
    for (const w of workers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
  };

  try {
    await new Promise<void>((resolveAll, rejectAll) => {
      let settled = false;

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        rejectAll(err instanceof Error ? err : new Error(String(err)));
      };

      const onAbort = () => {
        terminateAll();
        fail(signal?.reason ?? new Error("Operation aborted"));
      };

      const cleanupAbort = () => {
        signal?.removeEventListener("abort", onAbort);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const dispatchNext = (worker: Worker) => {
        if (settled || nextChunkIdx >= chunks.length) return;
        const chunkId = nextChunkIdx++;
        worker.postMessage({
          type: "chunk",
          chunkId,
          items: chunks[chunkId]!,
        } satisfies ParseWorkerInbound);
      };

      for (const worker of workers) {
        worker.onmessage = (event: MessageEvent<ParseWorkerOutbound>) => {
          if (settled) return;
          const msg = event.data;

          if (msg.type === "ready") {
            dispatchNext(worker);
            return;
          }

          if (msg.type === "chunkResult") {
            for (const item of msg.results) {
              results[item.index] = item;
            }
            completedFiles += msg.results.length;
            completedChunks++;
            onProgress?.(completedFiles, items.length);

            if (completedChunks >= chunks.length) {
              settled = true;
              cleanupAbort();
              resolveAll();
            } else {
              dispatchNext(worker);
            }
            return;
          }

          if (msg.type === "error") {
            fail(new Error(`Parse worker error: ${msg.message}`));
          }
        };

        worker.onerror = (ev) => {
          fail(
            new Error(`Parse worker crashed: ${ev.message || "unknown error"}`),
          );
        };

        worker.addEventListener("close", () => {
          if (!settled && completedChunks < chunks.length) {
            fail(
              new Error(
                "Parse worker exited unexpectedly before completing assigned chunks.",
              ),
            );
          }
        });
      }
    });

    return { results, workersUsed: workerCount };
  } finally {
    terminateAll();
  }
}
