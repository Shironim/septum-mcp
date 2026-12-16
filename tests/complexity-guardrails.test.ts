import { buildScopedImportRelationships } from "../src/core/resolver/dependency-analysis.ts";
import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { SeptumDatabase } from "../src/core/database/client.ts";
import { SeptumRepository } from "../src/core/database/repository.ts";
import { ConfigLoader } from "../src/core/config/loader.ts";
import { IngestionPipeline } from "../src/core/ingestion/pipeline.ts";
import { BoundaryEvaluator } from "../src/core/boundary/evaluator.ts";
import { ImportResolver } from "../src/core/resolver/import-resolver.ts";
import { ModuleResolver } from "../src/core/resolver/module-resolver.ts";
import { handleCheckBoundary } from "../src/mcp/tools/boundary.ts";
import { auditStagedFiles } from "../src/core/boundary/staged-auditor.ts";
import { WorkspaceManager } from "../src/mcp/workspace-manager.ts";
import { ReadWriteWorkQueue } from "../src/core/resources/work-queue.ts";

describe("Big-O Complexity & Concurrency Guardrails", () => {
  it("uses idx_symbols_name and idx_symbols_leaf_name in findSymbolsByName (no SCAN symbols)", () => {
    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const domainId = repo.upsertDomain("app", {
        root: "app",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      });
      const fileId = repo.upsertFile(
        domainId,
        "app/service.ts",
        "service",
        "hash1",
        10,
        0,
        100,
      );
      repo.replaceFileSymbols(fileId, [
        {
          name: "App\\Services\\OrderService::createOrder",
          kind: "method",
          signature: "createOrder(): void",
          visibility: "public",
          line_start: 1,
          line_end: 5,
        },
      ]);

      const planRows = db.raw
        .query<{ detail: string }, [string, string]>(
          `EXPLAIN QUERY PLAN
           SELECT s.*, f.path AS file_path, f.content_hash AS indexed_content_hash, d.name AS domain_name
           FROM symbols s JOIN files f ON s.file_id = f.id JOIN domains d ON f.domain_id = d.id
           WHERE (s.name = ? OR s.leaf_name = ?)`,
        )
        .all("createOrder", "createOrder");

      const details = planRows.map((r) => r.detail).join(" | ");
      expect(details).toContain("idx_symbols_name");
      expect(details).toContain("idx_symbols_leaf_name");
      expect(details).not.toContain("SCAN symbols");
      expect(details).not.toContain("SCAN s");

      const found = repo.findSymbolsByName("createOrder");
      expect(found).toHaveLength(1);
      expect(found[0]!.name).toBe("App\\Services\\OrderService::createOrder");
    } finally {
      db.close();
    }
  });

  it("calls getImportEvidence at most once per septum_boundary(scope='file') invocation", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-guard-evidence-"));
    const db = new SeptumDatabase(":memory:");
    try {
      mkdirSync(join(root, "app"), { recursive: true });
      mkdirSync(join(root, "shared"), { recursive: true });
      writeFileSync(
        join(root, "app/main.ts"),
        `import { helper } from "../shared/helper";\nexport function main() { return helper(); }\n`,
      );
      writeFileSync(
        join(root, "shared/helper.ts"),
        `export function helper() { return 1; }\n`,
      );

      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        app: {
          root: "app",
          allowed_dependencies: ["shared"],
          forbidden_dependencies: [],
          archetypes: {},
        },
        shared: {
          root: "shared",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      const spy = spyOn(repo, "getImportEvidence");
      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const res = await handleCheckBoundary(
        evaluator,
        config,
        {
          file_path: "app/main.ts",
          proposed_imports: ["../shared/helper"],
          format: "json",
        },
        repo,
        root,
      );
      const payload = JSON.parse(res.content[0]!.text);
      expect(payload.status).toBe("approved");
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
      spy.mockRestore();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("allows concurrent read-only work across workspaces and within a workspace without serialization", async () => {
    const rw = new ReadWriteWorkQueue();
    const events: string[] = [];
    let releaseReader1!: () => void;
    const reader1Started = new Promise<void>((resolve) => {
      void rw.runRead(async () => {
        events.push("r1-start");
        resolve();
        await new Promise<void>((r) => {
          releaseReader1 = r;
        });
        events.push("r1-end");
      });
    });
    await reader1Started;

    // Second reader must start and finish while reader 1 is still active
    await rw.runRead(async () => {
      events.push("r2-start");
      events.push("r2-end");
    });
    expect(events).toEqual(["r1-start", "r2-start", "r2-end"]);
    releaseReader1();
    await rw.drain();

    // Cross-workspace isolation in WorkspaceManager
    const rootA = mkdtempSync(join(tmpdir(), "septum-ws-a-"));
    const rootB = mkdtempSync(join(tmpdir(), "septum-ws-b-"));
    const manager = new WorkspaceManager();
    try {
      for (const [r, name] of [
        [rootA, "a"],
        [rootB, "b"],
      ] as const) {
        mkdirSync(join(r, "src"), { recursive: true });
        writeFileSync(join(r, "package.json"), JSON.stringify({ name }));
        writeFileSync(
          join(r, "septum.config.json"),
          JSON.stringify({ domains: { src: { root: "src" } } }),
        );
        writeFileSync(join(r, "src/index.ts"), `export const ${name} = 1;\n`);
      }

      const leaseA = manager.acquire(rootA);
      const leaseB = manager.acquire(rootB);
      try {
        let releaseA!: () => void;
        let aEntered!: () => void;
        const aEnteredPromise = new Promise<void>((r) => {
          aEntered = r;
        });
        const taskA = manager.runInWorkspace(leaseA.context, async () => {
          aEntered();
          await new Promise<void>((r) => {
            releaseA = r;
          });
          return "A";
        });

        await aEnteredPromise;
        // Workspace B must complete immediately without waiting for Workspace A
        const resultB = await manager.runInWorkspace(
          leaseB.context,
          async () => "B",
        );
        expect(resultB).toBe("B");

        releaseA();
        expect(await taskA).toBe("A");
      } finally {
        leaseA.release();
        leaseB.release();
      }
    } finally {
      await manager.close();
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  });

  it("fast-paths auditStagedFiles when interpretationChanged is false and sync is current", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-staged-fast-"));
    const db = new SeptumDatabase(":memory:");
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: root,
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: root });

      const put = (file: string, content: string) => {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), content);
      };
      put(
        "app/main.ts",
        `import { ok } from "../shared/ok";\nexport function main() { return ok(); }\n`,
      );
      put("shared/ok.ts", `export function ok() { return 1; }\n`);
      put("domain_b/b.ts", `export function b() { return 2; }\n`);

      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        app: {
          root: "app",
          allowed_dependencies: ["shared"],
          forbidden_dependencies: ["domain_b"],
          archetypes: {},
        },
        shared: {
          root: "shared",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        domain_b: {
          root: "domain_b",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      // Stage a forbidden import in app/main.ts without touching domain_b/b.ts or shared/ok.ts
      put(
        "app/main.ts",
        `import { b } from "../domain_b/b";\nexport function main() { return b(); }\n`,
      );
      execFileSync("git", ["add", "app/main.ts"], { cwd: root });

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const result = await auditStagedFiles(evaluator, config, root, repo);
      expect(result.files).toEqual(["app/main.ts"]);
      expect(result.violations.length).toBeGreaterThan(0);
      expect(result.violations[0]!.target_domain).toBe("domain_b");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves each staged dependency at most once via batch-cached ImportResolver in auditStagedFiles", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-staged-once-"));
    const db = new SeptumDatabase(":memory:");
    const resolveSpy = spyOn(ImportResolver.prototype, "resolve");
    try {
      execFileSync("git", ["init", "-q"], { cwd: root });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: root,
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: root });

      const put = (file: string, content: string) => {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), content);
      };
      put("package.json", '{"name":"staged-once"}\n');
      put("shared/a.ts", "export const a = 1;\n");
      put("shared/b.ts", "export const b = 2;\n");
      put(
        "app/f1.ts",
        `import { a } from "../shared/a";\nimport { b } from "../shared/b";\nexport const f1 = a + b;\n`,
      );
      put(
        "app/f2.ts",
        `import { a } from "../shared/a";\nimport { b } from "../shared/b";\nexport const f2 = a + b;\n`,
      );

      execFileSync("git", ["add", "."], { cwd: root });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });

      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        app: {
          root: "app",
          allowed_dependencies: ["shared"],
          forbidden_dependencies: [],
          archetypes: {},
        },
        shared: {
          root: "shared",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      await new IngestionPipeline(repo, root).run(config);

      // Modify and stage app/f1.ts + app/f2.ts (4 total imports)
      put(
        "app/f1.ts",
        `import { a } from "../shared/a";\nimport { b } from "../shared/b";\nexport const f1 = a + b + 1;\n`,
      );
      put(
        "app/f2.ts",
        `import { a } from "../shared/a";\nimport { b } from "../shared/b";\nexport const f2 = a + b + 2;\n`,
      );
      execFileSync("git", ["add", "app/f1.ts", "app/f2.ts"], { cwd: root });

      resolveSpy.mockClear();
      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const result = await auditStagedFiles(evaluator, config, root, repo);
      expect(result.violations).toEqual([]);
      // 4 dependencies total -> resolved once each (not 2x or 3x across proposal & cycle checks)
      expect(resolveSpy.mock.calls.length).toBe(4);
    } finally {
      resolveSpy.mockRestore();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("populates dependencies.resolved_target_file and uses idx_dependencies_resolved_target for scoped queries", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-resolved-idx-"));
    const db = new SeptumDatabase(":memory:");
    try {
      const put = (file: string, content: string) => {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), content);
      };
      put(
        "package.json",
        '{"name":"resolved-idx","dependencies":{"zod":"^3.0.0"}}\n',
      );
      put(
        "tsconfig.json",
        '{"compilerOptions":{"paths":{"@alias":["src/shared/index.ts"]}}}\n',
      );
      put("src/shared/index.ts", "export const secret = 42;\n");
      put("src/app/styles.css", "body {}\n");
      put(
        "src/app/main.ts",
        [
          `import { z } from "zod";`,
          `import "./styles.css";`,
          `import { secret } from "@alias";`,
          `export const val = [z, secret];`,
        ].join("\n"),
      );

      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        app: {
          root: "src/app",
          allowed_dependencies: ["shared"],
          forbidden_dependencies: [],
          archetypes: {},
        },
        shared: {
          root: "src/shared",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      // Verify EXPLAIN QUERY PLAN uses idx_dependencies_resolved_target (no SCAN dependencies)
      const planRows = db.raw
        .query<{ detail: string }, [string]>(
          `EXPLAIN QUERY PLAN
           SELECT f.path AS source_file, d.name AS source_domain, dep.line_number,
                  dep.target_symbol_or_path AS target, dep.import_statement AS statement,
                  dep.is_external, dep.resolved_target_file
           FROM dependencies dep
           JOIN files f ON dep.source_file_id = f.id
           JOIN domains d ON f.domain_id = d.id
           WHERE dep.resolved_target_file IN (?)`,
        )
        .all("src/shared/index.ts");
      const details = planRows.map((r) => r.detail).join(" | ");
      expect(details).toContain("idx_dependencies_resolved_target");
      expect(details).not.toContain("SCAN dependencies");
      expect(details).not.toContain("SCAN dep");

      // Verify stored resolved_target_file values
      const rows = repo.getDependencyResolutionRows();
      const aliasRow = rows.find((r) => r.target === "@alias");
      const externalRow = rows.find((r) => r.target === "zod");
      const assetRow = rows.find((r) => r.target === "./styles.css");
      expect(aliasRow?.resolved_target_file).toBe("src/shared/index.ts");
      expect(externalRow?.resolved_target_file).toBeNull();
      expect(assetRow?.resolved_target_file).toBeNull();

      // Verify getScopedImportRelationships finds inbound @alias -> src/shared/index.ts without full table scan
      const fullScanSpy = spyOn(
        repo.dependencies,
        "getAllDependenciesWithDomains",
      );
      const scoped = buildScopedImportRelationships(repo.dependencies, root, {
        sourceOrTargetPaths: new Set(["src/shared/index.ts"]),
      });
      expect(fullScanSpy.mock.calls.length).toBe(0);
      expect(
        scoped.some(
          (e) =>
            e.source.file === "src/app/main.ts" &&
            e.resolution.source.target === "@alias",
        ),
      ).toBe(true);
      fullScanSpy.mockRestore();

      // Verify JIT single-file ingestFile also populates resolved_target_file
      put("src/shared/helper.ts", "export const helper = 99;\n");
      put(
        "src/app/jit.ts",
        `import { helper } from "../shared/helper";\nexport const h = helper;\n`,
      );
      await pipeline.ingestFile(join(root, "src/app/jit.ts"), config);
      const jitRows = repo.getDependencyResolutionRows({
        filePaths: ["src/app/jit.ts"],
      });
      expect(jitRows).toHaveLength(1);
      expect(jitRows[0]!.resolved_target_file).toBe("src/shared/helper.ts");
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
