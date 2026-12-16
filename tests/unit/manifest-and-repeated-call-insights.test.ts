import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { analyzeUnusedManifestDependencies } from "../../src/core/architecture/manifest-hygiene.ts";
import { auditWorkspaceArchitecture } from "../../src/core/architecture/audit-architecture.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 2 deterministic insights (unused manifest deps & repeated heavy calls)", () => {
  it("detects unused runtime dependencies in package.json and go.mod", () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-p2-manifest-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "demo",
        dependencies: {
          zod: "^4.0.0",
          yaml: "^2.7.0",
          "@types/node": "^22.0.0",
        },
        scripts: {
          lint: "eslint .",
        },
      }),
      "utf-8",
    );
    writeFileSync(
      join(dir, "go.mod"),
      [
        "module example.com/demo",
        "go 1.23",
        "require (",
        "\tgithub.com/gin-gonic/gin v1.10.0",
        "\tgithub.com/google/uuid v1.6.0",
        "\tgolang.org/x/sys v0.20.0 // indirect",
        ")",
      ].join("\n"),
      "utf-8",
    );

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);
    const domId = repo.upsertDomain(
      "core",
      {
        root: "src",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
      dir,
    );
    const fileId = repo.upsertFile(domId, "src/index.ts", "service", "h1", 5);
    repo.replaceFileDependencies(fileId, [
      {
        target: "zod/v4",
        statement: 'import { z } from "zod/v4";',
        line_number: 1,
        is_external: true,
      },
      {
        target: "github.com/gin-gonic/gin",
        statement: 'import "github.com/gin-gonic/gin"',
        line_number: 2,
        is_external: true,
      },
    ]);

    const unused = analyzeUnusedManifestDependencies(repo, dir);
    const names = unused.map((u) => `${u.manifest}:${u.package_name}`);
    expect(names).toContain("package.json:yaml");
    expect(names).not.toContain("package.json:zod");
    expect(names).not.toContain("package.json:@types/node");
    expect(names).toContain("go.mod:github.com/google/uuid");
    expect(names).not.toContain("go.mod:github.com/gin-gonic/gin");
    expect(names).not.toContain("go.mod:golang.org/x/sys");
  });

  it("detects repeated heavy calls across callees of an orchestrator and avoids false positives when hoisted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-p2-heavy-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src/a.ts"),
      'import { readFileSync } from "node:fs";\nexport function readA(p: string) { return readFileSync(p, "utf-8"); }\n',
      "utf-8",
    );
    writeFileSync(
      join(dir, "src/b.ts"),
      'import { readFileSync } from "node:fs";\nexport function readB(p: string) { return readFileSync(p, "utf-8"); }\n',
      "utf-8",
    );
    writeFileSync(
      join(dir, "src/orchestrator.ts"),
      [
        'import { readA } from "./a.ts";',
        'import { readB } from "./b.ts";',
        "export function runAll(p: string) { return [readA(p), readB(p)]; }",
      ].join("\n"),
      "utf-8",
    );

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);
    const cfg = SeptumConfigSchema.parse({
      domains: { core: { root: "src" } },
    });
    const pipeline = new IngestionPipeline(repo, dir);
    await pipeline.run(cfg);

    const report = await auditWorkspaceArchitecture(repo, cfg, dir);
    expect(report.summary.repeated_heavy_calls).toBe(1);
    expect(report.hygiene_audit.repeated_heavy_calls[0]).toEqual({
      orchestrator: "src/orchestrator.ts",
      domain: "core",
      heavy_call: "readFileSync",
      callee_files: ["src/a.ts", "src/b.ts"],
    });
  });
});
