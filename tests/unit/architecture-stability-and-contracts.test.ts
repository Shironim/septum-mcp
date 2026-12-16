import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { auditWorkspaceArchitecture } from "../../src/core/architecture/audit-architecture.ts";

describe("Architecture Phase 4: Cohesion, SDP/SAP Stability, and Contract Encapsulation", () => {
  test("detects mixed-responsibility files, SDP/zone_of_pain, leaky signatures, and deep internal imports", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-arch-p4-"));
    try {
      mkdirSync(join(root, "src/core/repositories"), { recursive: true });
      mkdirSync(join(root, "src/core/service"), { recursive: true });
      mkdirSync(join(root, "src/feature/service"), { recursive: true });
      mkdirSync(join(root, "src/volatile"), { recursive: true });
      mkdirSync(join(root, "src/app"), { recursive: true });

      // Stable core internal implementation + leaky signature in service layer
      writeFileSync(
        join(root, "src/core/repositories/secret-repo.ts"),
        "export class InternalSecretRepo { find(): string { return 'ok'; } }\n",
      );
      writeFileSync(
        join(root, "src/core/service/leaky-service.ts"),
        [
          "import { VolatileHelper } from '../../volatile/helper';",
          "export interface LeakyTxPort { run(tx: pgx.Tx, ctx: echo.Context): Promise<void>; }",
          "export class CoreService { run(): string { return new VolatileHelper().help(); } }",
          "",
        ].join("\n"),
      );

      // Volatile domain with no incoming dependents except from core (I=1.0 -> triggers SDP violation from core)
      writeFileSync(
        join(root, "src/volatile/helper.ts"),
        [
          "import { InternalSecretRepo } from '../core/repositories/secret-repo';",
          "export class VolatileHelper { help(): string { return new InternalSecretRepo().find(); } }",
          "",
        ].join("\n"),
      );

      // Mixed-responsibility file in feature domain: touches database + transport + fs
      writeFileSync(
        join(root, "src/feature/service/god-service.ts"),
        [
          "import { readFileSync } from 'node:fs';",
          "import { InternalSecretRepo } from '../../core/repositories/secret-repo';",
          "import { HttpServer } from '../../app/server';",
          "export class GodService {",
          "  run() { return { readFileSync, repo: new InternalSecretRepo(), srv: HttpServer }; }",
          "}",
          "",
        ].join("\n"),
      );

      // Composition root (excluded from mixed-responsibility and SDP checks)
      writeFileSync(
        join(root, "src/app/server.ts"),
        [
          "import { readFileSync } from 'node:fs';",
          "import { CoreService } from '../core/service/leaky-service';",
          "import { GodService } from '../feature/service/god-service';",
          "export class HttpServer { start() { return [readFileSync, CoreService, GodService]; } }",
          "",
        ].join("\n"),
      );

      const config = SeptumConfigSchema.parse({
        domains: {
          core: {
            root: "src/core",
            allowed_dependencies: ["volatile"],
            forbidden_dependencies: [],
          },
          volatile: {
            root: "src/volatile",
            allowed_dependencies: ["core"],
            forbidden_dependencies: [],
          },
          feature: {
            root: "src/feature",
            allowed_dependencies: ["core", "app"],
            forbidden_dependencies: [],
          },
          app: {
            root: "src/app",
            role: "composition_root",
            allowed_dependencies: ["core", "feature", "volatile"],
            forbidden_dependencies: [],
          },
        },
      });

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      const report = await auditWorkspaceArchitecture(repo, config, root);

      expect(
        report.cohesion_audit.mixed_responsibility_count,
      ).toBeGreaterThanOrEqual(1);
      const godFinding = report.cohesion_audit.findings.find(
        (f) => f.file === "src/feature/service/god-service.ts",
      );
      expect(godFinding).toBeDefined();
      expect(godFinding!.subsystems_touched).toContain("database_persistence");
      expect(godFinding!.subsystems_touched).toContain("transport_io");
      expect(godFinding!.subsystems_touched).toContain("filesystem_os");
      // Composition root should not be flagged as mixed-responsibility
      expect(
        report.cohesion_audit.findings.some(
          (f) => f.file === "src/app/server.ts",
        ),
      ).toBe(false);

      expect(
        report.contract_audit.leaky_signatures.length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        report.contract_audit.leaky_signatures.some(
          (ls) =>
            ls.file === "src/core/service/leaky-service.ts" &&
            ls.leaked_type === "pgx.Tx" &&
            ls.category === "infra_leak",
        ),
      ).toBe(true);
      expect(
        report.contract_audit.leaky_signatures.some(
          (ls) =>
            ls.file === "src/core/service/leaky-service.ts" &&
            ls.leaked_type === "echo.Context" &&
            ls.category === "transport_leak",
        ),
      ).toBe(true);

      expect(
        report.contract_audit.deep_imports.some(
          (di) =>
            di.file === "src/feature/service/god-service.ts" &&
            di.target_file === "src/core/repositories/secret-repo.ts",
        ),
      ).toBe(true);

      const coreMetric = report.stability_audit.domains.find(
        (d) => d.domain === "core",
      );
      expect(coreMetric).toBeDefined();
      expect(coreMetric!.afferent_ca).toBeGreaterThanOrEqual(1);

      expect(
        report.refactoring_roadmap.some(
          (s) => s.category === "leaky_signature",
        ),
      ).toBe(true);
      expect(
        report.refactoring_roadmap.some((s) => s.category === "deep_import"),
      ).toBe(true);
      expect(
        report.refactoring_roadmap.some(
          (s) => s.category === "mixed_responsibility",
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
