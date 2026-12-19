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

describe("Architecture Contract Surface & Multi-Language Leaky Patterns", () => {
  it("detects multi-language leaky signatures and over-exposed domain public surfaces", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-contract-surface-"));
    try {
      mkdirSync(join(root, "py_core"), { recursive: true });
      mkdirSync(join(root, "rs_core"), { recursive: true });
      mkdirSync(join(root, "billing"), { recursive: true });
      mkdirSync(join(root, "app"), { recursive: true });

      // Python service leaking sqlite3.Connection & fastapi.Request
      writeFileSync(
        join(root, "py_core/usecase.py"),
        [
          "def run_billing(conn: sqlite3.Connection, req: fastapi.Request) -> None:",
          "    pass",
          "",
        ].join("\n"),
      );

      // Rust service leaking sqlx::PgPool
      writeFileSync(
        join(root, "rs_core/service.rs"),
        ["pub fn settle_invoice(pool: &sqlx::PgPool) {}", ""].join("\n"),
      );

      // Over-exposed domain: 6 public symbols across files, only 1 in a file imported cross-domain (1/6 = 0.17 < 0.30)
      writeFileSync(
        join(root, "billing/api.ts"),
        "export function chargeCard() { return true; }\n",
      );
      writeFileSync(
        join(root, "billing/internal_helpers.ts"),
        [
          "export function helperA() { return 1; }",
          "export function helperB() { return 2; }",
          "export function helperC() { return 3; }",
          "export function helperD() { return 4; }",
          "export function helperE() { return 5; }",
        ].join("\n"),
      );

      writeFileSync(
        join(root, "app/main.ts"),
        [
          'import { chargeCard } from "../billing/api.ts";',
          "export function main() { return chargeCard(); }",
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
          py_core: {
            root: "py_core",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          rs_core: {
            root: "rs_core",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          billing: {
            root: "billing",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          app: {
            root: "app",
            role: "composition_root",
            allowed_dependencies: ["billing"],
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

      const leakyTypes = audit.contract_audit.leaky_signatures.map(
        (l: any) => `${l.file}:${l.category}:${l.leaked_type}`,
      );
      expect(leakyTypes).toContain(
        "py_core/usecase.py:infra_leak:sqlite3.Connection",
      );
      expect(leakyTypes).toContain(
        "py_core/usecase.py:transport_leak:fastapi.Request",
      );
      expect(leakyTypes).toContain(
        "rs_core/service.rs:infra_leak:sqlx::PgPool",
      );

      expect(audit.summary.over_exposed_domains).toBe(1);
      const billingSurface = audit.contract_audit.public_surface.find(
        (p: any) => p.domain === "billing",
      );
      expect(billingSurface).toMatchObject({
        domain: "billing",
        total_public_symbols: 6,
        cross_domain_used_symbols: 1,
        public_surface_ratio: 0.17,
        over_exposed: true,
      });
      expect(
        audit.refactoring_roadmap.some(
          (r: any) =>
            r.category === "over_exposed_surface" && r.target === "billing",
        ),
      ).toBe(true);
      expect(res.content[0]!.text).toContain("1 over-exposed domain(s)");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("counts only cross-domain referenced symbols when a single file exports multiple symbols", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-contract-symbol-level-"));
    try {
      mkdirSync(join(root, "billing"), { recursive: true });
      mkdirSync(join(root, "app"), { recursive: true });

      writeFileSync(
        join(root, "billing/mixed.ts"),
        [
          "export function usedFn() { return 1; }",
          "export function internalA() { return 2; }",
          "export function internalB() { return 3; }",
          "export function internalC() { return 4; }",
          "export function internalD() { return 5; }",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "app/main.ts"),
        [
          'import { usedFn } from "../billing/mixed.ts";',
          "export function main() { return usedFn(); }",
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
        },
        domains: {
          billing: {
            root: "billing",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          app: {
            root: "app",
            role: "composition_root",
            allowed_dependencies: ["billing"],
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
        MapToolSchema.parse({ action: "audit_architecture", format: "json" }),
        root,
      );
      const audit = JSON.parse(res.content[0]!.text);
      const billingSurface = audit.contract_audit.public_surface.find(
        (p: { domain: string }) => p.domain === "billing",
      );
      expect(billingSurface).toMatchObject({
        domain: "billing",
        total_public_symbols: 5,
        cross_domain_used_symbols: 1,
        public_surface_ratio: 0.2,
        over_exposed: true,
      });

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
