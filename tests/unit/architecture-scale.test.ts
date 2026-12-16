import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { analyzeFileCohesion } from "../../src/core/architecture/cohesion-analyzer.ts";
import { analyzeDomainStability } from "../../src/core/architecture/stability-analyzer.ts";
import { AuditFileCache } from "../../src/core/architecture/audit-cache.ts";
import { auditWorkspaceArchitecture } from "../../src/core/architecture/audit-architecture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "septum-scale-"));
  tempDirs.push(dir);
  const db = new Database(":memory:");
  initializeDatabaseSchema(db);
  const repo = new SeptumRepository(db);
  return { dir, repo };
}

describe("Large-scale & multi-language architecture improvements", () => {
  it("applies language-adaptive bloated_file_lines and config overrides", async () => {
    const { dir, repo } = createTempRepo();
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/Service.java"),
      "public class Service {}\n",
      "utf-8",
    );
    writeFileSync(
      join(dir, "src/service.py"),
      "class Service:\n    pass\n",
      "utf-8",
    );

    const coreId = repo.upsertDomain(
      "core",
      {
        root: "src",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
      dir,
    );
    const javaFileId = repo.upsertFile(
      coreId,
      "src/Service.java",
      "service",
      "h1",
      500,
    );
    const pyFileId = repo.upsertFile(
      coreId,
      "src/service.py",
      "service",
      "h2",
      380,
    );

    const javaDeps = Array.from({ length: 15 }, (_, i) => ({
      target: `com.example.Dep${i}`,
      statement: `import com.example.Dep${i};`,
      line_number: i + 1,
      is_external: true,
    }));
    const pyDeps = Array.from({ length: 15 }, (_, i) => ({
      target: `dep_${i}`,
      statement: `import dep_${i}`,
      line_number: i + 1,
      is_external: true,
    }));
    repo.replaceFileDependencies(javaFileId, javaDeps);
    repo.replaceFileDependencies(pyFileId, pyDeps);

    const defaultCfg = SeptumConfigSchema.parse({
      domains: { core: { root: "src" } },
    });
    const navFiles = repo.getNavigationFiles();
    const res1 = await analyzeFileCohesion(repo, defaultCfg, dir, navFiles);
    // 500 lines < Java default (600) => not bloated; 380 lines >= Python default (350) => bloated
    expect(res1.findings.some((f) => f.file === "src/Service.java")).toBe(
      false,
    );
    expect(res1.findings.some((f) => f.file === "src/service.py")).toBe(true);

    const overrideCfg = SeptumConfigSchema.parse({
      settings: {
        architecture_thresholds: {
          bloated_file_lines_by_language: { java: 450, python: 500 },
        },
      },
      domains: { core: { root: "src" } },
    });
    const res2 = await analyzeFileCohesion(repo, overrideCfg, dir, navFiles);
    expect(res2.findings.some((f) => f.file === "src/Service.java")).toBe(true);
    expect(res2.findings.some((f) => f.file === "src/service.py")).toBe(false);
  });

  it("flags overly coarse domains in stability audit", () => {
    const { dir, repo } = createTempRepo();
    const monolithId = repo.upsertDomain(
      "monolith",
      {
        root: "monolith",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
      dir,
    );
    const sharedId = repo.upsertDomain(
      "shared",
      {
        root: "shared",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
      dir,
    );

    for (let i = 0; i < 20; i++) {
      repo.upsertFile(monolithId, `monolith/f${i}.ts`, "service", `hm${i}`, 20);
    }
    for (let i = 0; i < 4; i++) {
      repo.upsertFile(sharedId, `shared/s${i}.ts`, "util", `hs${i}`, 20);
    }

    const cfg = SeptumConfigSchema.parse({
      domains: {
        monolith: { root: "monolith" },
        shared: { root: "shared" },
      },
    });
    const summary = analyzeDomainStability(
      repo,
      cfg,
      repo.getNavigationFiles(),
      [],
    );
    expect(summary.coarse_domains.length).toBe(1);
    expect(summary.coarse_domains[0]?.domain).toBe("monolith");
    expect(summary.coarse_domains[0]?.file_share).toBeGreaterThan(0.5);
  });

  it("uses density-normalized cohesion/hygiene scoring for larger workspaces", async () => {
    const { dir, repo } = createTempRepo();
    mkdirSync(join(dir, "app"), { recursive: true });
    const appId = repo.upsertDomain(
      "app",
      {
        root: "app",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
      dir,
    );

    for (let i = 0; i < 120; i++) {
      const filePath = `app/mod_${i}.ts`;
      writeFileSync(
        join(dir, filePath),
        `export const val${i} = ${i};\n`,
        "utf-8",
      );
      const fileId = repo.upsertFile(appId, filePath, "service", `h${i}`, 10);
      repo.replaceFileSymbols(fileId, [
        {
          name: `fn${i}`,
          kind: "function",
          signature: `export function fn${i}()`,
          visibility: "public",
          line_start: 1,
          line_end: 1,
          line_count: 1,
          nesting_depth: 0,
        },
      ]);
    }

    const cfg = SeptumConfigSchema.parse({
      settings: {
        architecture_thresholds: {
          coarse_domain_file_share: 0.99,
          coarse_domain_max_files: 500,
        },
      },
      domains: { app: { root: "app" } },
    });
    const report = await auditWorkspaceArchitecture(repo, cfg, dir);
    // 120 dead exports in 120 files => deadExportPenalty capped at 6 (instead of unbounded count penalty)
    expect(report.summary.dead_exports).toBe(120);
    expect(report.score).toBe(94);
  });

  it("caches file contents, TypeScript SourceFiles, and Tree-sitter roots in AuditFileCache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-cache-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "sample.ts"),
      "export class Demo { x = 1; }\n",
      "utf-8",
    );
    writeFileSync(join(dir, "sample.py"), "class Demo:\n    pass\n", "utf-8");

    const cache = new AuditFileCache();
    try {
      const c1 = cache.getContent(dir, "sample.ts");
      const c2 = cache.getContent(dir, "sample.ts");
      expect(c1).toBe(c2);
      expect(cache.getContent(dir, "missing.ts")).toBeNull();

      const sf1 = cache.getTsSourceFile("sample.ts", c1!);
      const sf2 = cache.getTsSourceFile("sample.ts", c1!);
      expect(sf1).toBe(sf2);

      const pyContent = cache.getContent(dir, "sample.py")!;
      const pyType1 = await cache.withTreeSitterRoot(
        "python",
        "sample.py",
        pyContent,
        (root) => root.type,
      );
      const pyType2 = await cache.withTreeSitterRoot(
        "python",
        "sample.py",
        pyContent,
        (root) => root.type,
      );
      expect(pyType1).toBe("module");
      expect(pyType2).toBe("module");
    } finally {
      cache.dispose();
    }
  });
});
