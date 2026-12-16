import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { auditWorkspaceArchitecture } from "../../src/core/architecture/audit-architecture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 audit remediation regressions", () => {
  it("preserves domain role and layer_policy when IngestionPipeline runs with empty config.domains", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-p1-pipeline-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src/app"), { recursive: true });
    writeFileSync(
      join(dir, "src/app/container.ts"),
      "export const container = {};\n",
      "utf-8",
    );

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);

    const layerPolicy = [
      { layer: "wiring", patterns: ["src/app/**"], allowed_layers: ["wiring"] },
    ];
    repo.upsertDomain(
      "app",
      {
        root: "src/app",
        role: "composition_root",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
        layer_policy: layerPolicy,
      },
      dir,
    );

    const emptyDomainsCfg = SeptumConfigSchema.parse({ domains: {} });
    const pipeline = new IngestionPipeline(repo, dir);
    await pipeline.run(emptyDomainsCfg);

    expect(emptyDomainsCfg.domains.app?.role).toBe("composition_root");
    expect(emptyDomainsCfg.domains.app?.layer_policy).toEqual(layerPolicy);
  });

  it("evaluates concern_rules and shared ImportEvidence cleanly in auditWorkspaceArchitecture", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-p1-audit-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src/usecase"), { recursive: true });
    writeFileSync(
      join(dir, "src/usecase/order_usecase.ts"),
      "export function createOrder() { audit.record('order'); }\n",
      "utf-8",
    );

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);

    const cfg = SeptumConfigSchema.parse({
      settings: {
        concern_rules: [
          {
            concern: "audit",
            call_patterns: ["audit.*"],
            allowed_layers: ["repository"],
          },
        ],
      },
      domains: {
        orders: {
          root: "src/usecase",
          archetypes: { "src/usecase/**": "usecase" },
        },
      },
    });

    const domainId = repo.upsertDomain("orders", cfg.domains.orders!, dir);
    repo.upsertFile(
      domainId,
      "src/usecase/order_usecase.ts",
      "usecase",
      "h1",
      1,
    );

    const report = await auditWorkspaceArchitecture(repo, cfg, dir);
    expect(report.summary.concern_violations).toBe(1);
    expect(report.concern_audit?.violations[0]?.matched_call).toBe(
      "audit.record",
    );
  });
});
