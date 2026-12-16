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

describe("Architecture Fundamentals Phase 6 (LCOM4, Dead Exports & Boundary Drift)", () => {
  it("detects low-cohesion classes (LCOM4), dead exports, and boundary error-handling drift", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-phase6-"));
    try {
      mkdirSync(join(root, "src/core"), { recursive: true });
      mkdirSync(join(root, "src/api"), { recursive: true });
      mkdirSync(join(root, "src/app"), { recursive: true });

      // 1. Low-cohesion TS class (2 disjoint clusters: mailer vs billing) + 1 dead export
      writeFileSync(
        join(root, "src/core/manager.ts"),
        [
          "export class AccountManager {",
          "  private mailer: any;",
          "  private billing: any;",
          "  sendWelcome() { return this.mailer.send(); }",
          "  sendReset() { return this.mailer.reset(); }",
          "  chargeCard() { return this.billing.charge(); }",
          "  refundCard() { return this.billing.refund(); }",
          "}",
          "export function unusedLegacyHelper() { return 42; }",
          "export function activeHelper() { return 'ok'; }",
        ].join("\n"),
      );

      // 2. Low-cohesion Python class (2 disjoint clusters)
      writeFileSync(
        join(root, "src/core/py_manager.py"),
        [
          "class PyManager:",
          "    def a1(self): return self.alpha.one()",
          "    def a2(self): return self.alpha.two()",
          "    def b1(self): return self.beta.one()",
          "    def b2(self): return self.beta.two()",
          "",
        ].join("\n"),
      );

      // 3. Boundary handlers: 2 with try/catch (one swallowed!), 1 missing error handling
      writeFileSync(
        join(root, "src/api/user_handler.ts"),
        [
          "export function getUser() {",
          "  try { return { ok: true }; } catch (err) { throw err; }",
          "}",
          "export function createUser() {",
          "  try { return { created: true }; } catch (err) { return { error: String(err) }; }",
          "}",
          "export function swallowUserError() {",
          "  try { return { ok: true }; } catch (err) {}",
          "}",
          "export function deleteUserRaw() {",
          "  return { deleted: true };",
          "}",
        ].join("\n"),
      );

      // Composition root imports AccountManager and activeHelper (but NOT unusedLegacyHelper)
      writeFileSync(
        join(root, "src/app/main.ts"),
        [
          'import { AccountManager, activeHelper } from "../core/manager.ts";',
          "export function boot() { return [new AccountManager(), activeHelper()]; }",
        ].join("\n"),
      );

      const config: ValidatedSeptumConfig = {
        version: "1.0",
        settings: {
          enforcement: "warn",
          db_path: ".septum/septum.db",
          ignore_patterns: [],
          folder_labels: {},
        },
        domains: {
          core: {
            root: "src/core",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          api: {
            root: "src/api",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          app: {
            root: "src/app",
            role: "composition_root",
            allowed_dependencies: ["core", "api"],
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

      // LCOM4 checks
      expect(audit.summary.low_cohesion_classes).toBe(2);
      const lcomNames = audit.cohesion_audit.lcom_findings.map(
        (f: any) => `${f.class_name}:${f.lcom_components}`,
      );
      expect(lcomNames).toContain("AccountManager:2");
      expect(lcomNames).toContain("PyManager:2");

      // Dead Exports checks
      const deadNames = audit.hygiene_audit.dead_exports.map(
        (d: any) => d.symbol,
      );
      expect(deadNames).toContain("unusedLegacyHelper");
      expect(deadNames).not.toContain("activeHelper");
      expect(deadNames).not.toContain("AccountManager");

      // Boundary Error-Handling Drift checks
      const driftIssues = audit.hygiene_audit.boundary_drift.map(
        (b: any) => `${b.entrypoint}:${b.issue}`,
      );
      expect(driftIssues).toContain("swallowUserError:swallowed_error");
      expect(driftIssues).toContain("deleteUserRaw:missing_error_handling");

      expect(res.content[0]!.text).toContain("2 low-cohesion class(es)");
      expect(res.content[0]!.text).toContain("- Hygiene & Boundary Drift:");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
