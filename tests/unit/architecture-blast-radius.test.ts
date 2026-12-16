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

describe("Architecture Fundamentals Phase 5 (Transitive Blast Radius & Gravity-Well)", () => {
  it("computes transitive blast radius percentages and detects utility gravity-well dumping grounds", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-phase5-"));
    try {
      mkdirSync(join(root, "src/core"), { recursive: true });
      mkdirSync(join(root, "src/utils"), { recursive: true });
      mkdirSync(join(root, "src/auth"), { recursive: true });
      mkdirSync(join(root, "src/orders"), { recursive: true });
      mkdirSync(join(root, "src/app"), { recursive: true });

      // Core leaf imported by utils -> auth & orders -> app (transitive chain)
      writeFileSync(
        join(root, "src/core/config.ts"),
        "export const APP_NAME = 'septum';\n",
      );

      // Gravity-well: utils is imported by auth and orders, AND imports back from core
      writeFileSync(
        join(root, "src/utils/helpers.ts"),
        [
          'import { APP_NAME } from "../core/config.ts";',
          "export function formatTitle(name: string) { return `${APP_NAME}:${name}`; }",
        ].join("\n"),
      );

      writeFileSync(
        join(root, "src/auth/service.ts"),
        [
          'import { formatTitle } from "../utils/helpers.ts";',
          "export function authBanner() { return formatTitle('auth'); }",
        ].join("\n"),
      );

      writeFileSync(
        join(root, "src/orders/service.ts"),
        [
          'import { formatTitle } from "../utils/helpers.ts";',
          "export function orderBanner() { return formatTitle('orders'); }",
        ].join("\n"),
      );

      writeFileSync(
        join(root, "src/app/main.ts"),
        [
          'import { authBanner } from "../auth/service.ts";',
          'import { orderBanner } from "../orders/service.ts";',
          "export function boot() { return [authBanner(), orderBanner()]; }",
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
          utils: {
            root: "src/utils",
            allowed_dependencies: ["core"],
            forbidden_dependencies: [],
            archetypes: {},
          },
          auth: {
            root: "src/auth",
            allowed_dependencies: ["utils"],
            forbidden_dependencies: [],
            archetypes: {},
          },
          orders: {
            root: "src/orders",
            allowed_dependencies: ["utils"],
            forbidden_dependencies: [],
            archetypes: {},
          },
          app: {
            root: "src/app",
            role: "composition_root",
            allowed_dependencies: ["auth", "orders"],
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

      expect(audit.summary.high_blast_radius_files).toBeGreaterThanOrEqual(1);
      expect(audit.summary.gravity_well_domains).toBe(1);

      const coreHotspot = audit.blast_radius_audit.top_hotspots.find(
        (h: any) => h.file === "src/core/config.ts",
      );
      expect(coreHotspot).toBeDefined();
      expect(coreHotspot.direct_fan_in).toBe(1);
      expect(coreHotspot.transitive_dependents).toBe(4); // utils/helpers, auth/service, orders/service, app/main
      expect(coreHotspot.blast_radius_percent).toBe(80); // 4/5 files

      expect(audit.blast_radius_audit.gravity_wells[0]).toMatchObject({
        domain: "utils",
        incoming_domains: ["auth", "orders"],
        outgoing_domains: ["core"],
      });

      expect(
        audit.refactoring_roadmap.some(
          (r: any) => r.category === "gravity_well" && r.target === "utils",
        ),
      ).toBe(true);
      expect(res.content[0]!.text).toContain("- Blast Radius & Gravity-Wells:");
      expect(res.content[0]!.text).toContain("src/core/config.ts 80%");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
