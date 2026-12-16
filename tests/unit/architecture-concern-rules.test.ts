import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import type { ValidatedSeptumConfig } from "../../src/core/config/schema.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { handleMapTool } from "../../src/mcp/tools/map.ts";
import { MapToolSchema } from "../../src/mcp/schemas/map.ts";

describe("Architecture Fundamentals Phase 3 (concern_rules)", () => {
  it("flags cross-cutting concern calls in disallowed layers while ignoring comments and strings", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-concerns-"));
    try {
      mkdirSync(join(root, "internal/sales"), { recursive: true });
      writeFileSync(
        join(root, "internal/sales/sale_handler.go"),
        [
          "package sales",
          "",
          "func HandleSale() {",
          "  response.OK()",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "internal/sales/sale_usecase.go"),
        [
          "package sales",
          "",
          '// audit.RecordTx("ignored comment")',
          "func CreateSale() {",
          '  _ = "response.Fail()"',
          "  audit.RecordTx()",
          "  response.Error()",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "internal/sales/sale_repo.go"),
        [
          "package sales",
          "",
          "func SaveSale() {",
          "  audit.RecordTx()",
          "}",
          "",
        ].join("\n"),
      );

      const config: ValidatedSeptumConfig = {
        version: "1.0",
        settings: {
          enforcement: "warn",
          db_path: ".septum/septum.db",
          ignore_patterns: [],
          folder_labels: {},
          layer_policy: [
            { layer: "handler", patterns: ["*_handler.go"] },
            { layer: "usecase", patterns: ["*_usecase.go"] },
            { layer: "repository", patterns: ["*_repo.go"] },
          ],
          concern_rules: [
            {
              concern: "audit",
              call_patterns: ["audit.*"],
              allowed_layers: ["repository"],
            },
            {
              concern: "http_response",
              call_patterns: ["response.*"],
              allowed_layers: ["handler"],
            },
          ],
        },
        domains: {
          sales: {
            root: "internal/sales",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
        },
      };

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      await new IngestionPipeline(repo, root).run(config);

      const res = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({ action: "audit_architecture", format: "text" }),
        root,
      );
      const audit = res.structuredContent as any;
      expect(audit.summary.concern_violations).toBe(2);
      expect(audit.concern_audit.rules_evaluated).toBe(2);
      expect(audit.concern_audit.violations.map((v: any) => v.concern)).toEqual(
        ["audit", "http_response"],
      );
      expect(
        audit.concern_audit.violations.every(
          (v: any) => v.file === "internal/sales/sale_usecase.go",
        ),
      ).toBe(true);
      expect(
        audit.refactoring_roadmap.some(
          (s: any) => s.phase === 4 && s.category === "concern_placement",
        ),
      ).toBe(true);

      const text = res.content[0]!.text;
      expect(text).toContain("- Concern Placement (2 violation(s)):");
      expect(text).toContain("[Phase 4 | concern_placement]");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
