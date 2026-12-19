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

describe("Architecture Audit Phase 1 Guards", () => {
  it("skips package.json unused dependency checks when no JS/TS files are indexed", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-manifest-guard-"));
    try {
      mkdirSync(join(root, "app/Services"), { recursive: true });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "laravel-frontend-fixture",
          dependencies: {
            "@inertiajs/vue3": "^2.0.0",
            ckeditor5: "^43.0.0",
            "chart.js": "^4.4.0",
            aos: "^2.3.4",
          },
        }),
      );
      writeFileSync(
        join(root, "app/Services/OrderService.php"),
        [
          "<?php",
          "namespace App\\Services;",
          "use Carbon\\Carbon;",
          "class OrderService {",
          "  public function now(): Carbon { return Carbon::now(); }",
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
        },
        domains: {
          services: {
            root: "app/Services",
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
        MapToolSchema.parse({ action: "audit_architecture", format: "json" }),
        root,
      );
      const report = JSON.parse(res.content[0]!.text);

      expect(report.summary.unused_manifest_dependencies).toBe(0);
      expect(report.hygiene_audit.unused_manifest_dependencies).toEqual([]);

      const totalPenalty = report.score_breakdown.reduce(
        (sum: number, item: { penalty: number }) => sum + item.penalty,
        0,
      );
      expect(report.score).toBe(Math.max(0, 100 - totalPenalty));

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports include_manifest_deps=false and caps dead_exports in compact mode", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-compact-cap-"));
    try {
      mkdirSync(join(root, "src/core"), { recursive: true });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "ts-cap-fixture",
          dependencies: {
            "unused-runtime-pkg": "^1.0.0",
          },
        }),
      );
      const exportsList = Array.from(
        { length: 35 },
        (_, i) => `export function unusedFn${i}() { return ${i}; }`,
      );
      writeFileSync(
        join(root, "src/core/exports.ts"),
        [
          'import path from "node:path";',
          "export const usedPath = path.sep;",
          ...exportsList,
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
          core: {
            root: "src/core",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
        },
      };

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      await new IngestionPipeline(repo, root).run(config);

      const compactRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "audit_architecture",
          format: "json",
          detail_level: "compact",
          include_manifest_deps: false,
        }),
        root,
      );
      const compact = JSON.parse(compactRes.content[0]!.text);

      expect(compact.summary.unused_manifest_dependencies).toBe(0);
      expect(compact.hygiene_audit.dead_exports_count).toBeGreaterThan(25);
      expect(compact.hygiene_audit.dead_exports.length).toBe(25);
      expect(compact.hygiene_audit.dead_exports_truncated).toBe(true);

      const fullRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "audit_architecture",
          format: "json",
          detail_level: "full",
        }),
        root,
      );
      const full = JSON.parse(fullRes.content[0]!.text);
      expect(full.hygiene_audit.dead_exports.length).toBe(
        full.hygiene_audit.dead_exports_count,
      );
      expect(full.hygiene_audit.dead_exports_truncated).toBeUndefined();
      expect(full.summary.unused_manifest_dependencies).toBe(1);

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
