import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASTParserEngine } from "../../src/core/parser/tree-sitter.ts";
import { parseFilesInWorkerPool } from "../../src/core/ingestion/parse-pool.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";

describe("septum parallel Tree-sitter parse pool", () => {
  it("matches single-threaded ASTParserEngine output across workers", async () => {
    const items = Array.from({ length: 80 }, (_, idx) => ({
      index: idx,
      fullPath: `/tmp/virtual/file-${idx}.ts`,
      relPath: `src/file-${idx}.ts`,
      archetype: "other" as const,
      content: `import { helper${idx} } from "./helper";\nexport function fn${idx}(x: number): number {\n  return helper${idx}(x + ${idx});\n}\n`,
    }));

    const poolRes = await parseFilesInWorkerPool({ items, maxWorkers: 2 });
    expect(poolRes).not.toBeNull();
    expect(poolRes!.workersUsed).toBeGreaterThanOrEqual(2);
    expect(poolRes!.results.length).toBe(items.length);

    const engine = new ASTParserEngine();
    for (const idx of [0, 17, 79]) {
      const single = await engine.parseFile(
        items[idx]!.fullPath,
        items[idx]!.content,
      );
      const parallel = poolRes!.results[idx]!.ast;
      expect(parallel.status).toBe(single.status);
      expect(parallel.symbols.map((s) => s.name)).toEqual(
        single.symbols.map((s) => s.name),
      );
      expect(
        parallel.dependencies.map((d) => ({
          target: d.target,
          statement: d.statement,
        })),
      ).toEqual(
        single.dependencies.map((d) => ({
          target: d.target,
          statement: d.statement,
        })),
      );
    }
  });

  it("returns null when SEPTUM_DISABLE_WORKERS=1 and rejects when AbortSignal is aborted", async () => {
    const item = {
      index: 0,
      fullPath: "/tmp/virtual/a.ts",
      relPath: "src/a.ts",
      archetype: "other" as const,
      content: "export const a = 1;",
    };

    const prev = process.env.SEPTUM_DISABLE_WORKERS;
    process.env.SEPTUM_DISABLE_WORKERS = "1";
    try {
      expect(await parseFilesInWorkerPool({ items: [item] })).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.SEPTUM_DISABLE_WORKERS;
      else process.env.SEPTUM_DISABLE_WORKERS = prev;
    }

    const controller = new AbortController();
    controller.abort(new Error("cancelled_test"));
    await expect(
      parseFilesInWorkerPool({ items: [item], signal: controller.signal }),
    ).rejects.toThrow("cancelled_test");
  });

  it("ingests 220+ files end-to-end through worker pool in IngestionPipeline", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-worker-ingest-"));
    try {
      const srcDir = join(root, "src");
      mkdirSync(srcDir, { recursive: true });
      for (let i = 0; i < 220; i++) {
        writeFileSync(
          join(srcDir, `mod_${i}.ts`),
          `export const val_${i} = ${i};\nexport function get_${i}() { return val_${i}; }\n`,
        );
      }

      const db = new SeptumDatabase(join(root, ".septum", "septum.db"));
      try {
        const repo = new SeptumRepository(db.raw);
        const pipeline = new IngestionPipeline(repo, root);
        const config = SeptumConfigSchema.parse({
          version: "1.0",
          domains: {
            core: { root: "./src" },
          },
        });
        const metrics = await pipeline.run(config);
        expect(metrics.files_updated).toBe(220);
        expect(metrics.symbols_indexed).toBeGreaterThanOrEqual(440);
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
