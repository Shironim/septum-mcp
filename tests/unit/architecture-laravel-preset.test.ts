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

describe("Architecture Audit Phase 2 Laravel Preset", () => {
  it("excludes Laravel framework entrypoints from orphans, dead exports, and over-exposed domains while respecting global exception handler", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-laravel-preset-"));
    try {
      mkdirSync(join(root, "app/Console/Commands"), { recursive: true });
      mkdirSync(join(root, "app/Policies"), { recursive: true });
      mkdirSync(join(root, "app/Http/Middleware"), { recursive: true });
      mkdirSync(join(root, "app/Http/Controllers"), { recursive: true });
      mkdirSync(join(root, "app/Exceptions"), { recursive: true });
      mkdirSync(join(root, "database/migrations"), { recursive: true });

      writeFileSync(join(root, "artisan"), "#!/usr/bin/env php\n");
      writeFileSync(
        join(root, "composer.json"),
        JSON.stringify({
          name: "acme/laravel-app",
          require: { "laravel/framework": "^11.0" },
        }),
      );

      writeFileSync(
        join(root, "app/Exceptions/ExceptionRegistrar.php"),
        [
          "<?php",
          "namespace App\\Exceptions;",
          "class ExceptionRegistrar {",
          "  public function register(): void {}",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "app/Http/Middleware/EnsureTenant.php"),
        [
          "<?php",
          "namespace App\\Http\\Middleware;",
          "class EnsureTenant {",
          "  public function handle($request, $next) { return $next($request); }",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "app/Console/Commands/SyncOrders.php"),
        [
          "<?php",
          "namespace App\\Console\\Commands;",
          "class SyncOrders {",
          "  public function handle(): int { return 0; }",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "app/Policies/OrderPolicy.php"),
        [
          "<?php",
          "namespace App\\Policies;",
          "class OrderPolicy {",
          "  public function view(): bool { return true; }",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "database/migrations/2026_01_01_000000_create_orders.php"),
        [
          "<?php",
          "class CreateOrders {",
          "  public function up(): void {}",
          "}",
          "",
        ].join("\n"),
      );
      // 2 handled controllers, 1 controller relying on global handler, 1 swallowing error
      writeFileSync(
        join(root, "app/Http/Controllers/HandledController.php"),
        [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class HandledController {",
          "  public function store($request) {",
          "    try { return $request->validate(['name' => 'required']); } catch (\\Throwable $e) { throw $e; }",
          "  }",
          "  public function update($request) {",
          "    try { return $request->validated(); } catch (\\Throwable $e) { throw $e; }",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "app/Http/Controllers/GlobalHandledController.php"),
        [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class GlobalHandledController {",
          "  public function index() {",
          "    return ['ok' => true];",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "app/Http/Controllers/SwallowController.php"),
        [
          "<?php",
          "namespace App\\Http\\Controllers;",
          "class SwallowController {",
          "  public function destroy() {",
          "    try { return true; } catch (\\Throwable $e) {}",
          "  }",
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
          console: {
            root: "app/Console",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          policies: {
            root: "app/Policies",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          database: {
            root: "database",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          exceptions: {
            root: "app/Exceptions",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          http: {
            root: "app/Http",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {
              controller: "controller",
            },
          },
        },
      };

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      await new IngestionPipeline(repo, root).run(config);

      const catalogRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          include_analysis: true,
          format: "json",
        }),
        root,
      );
      const catalog = JSON.parse(catalogRes.content[0]!.text);
      const orphanPaths = (catalog.analysis?.orphan_files ?? []).map(
        (o: { path: string }) => o.path,
      );
      expect(orphanPaths).not.toContain(
        "app/Exceptions/ExceptionRegistrar.php",
      );
      expect(orphanPaths).not.toContain("app/Http/Middleware/EnsureTenant.php");
      expect(orphanPaths).not.toContain("app/Console/Commands/SyncOrders.php");
      expect(orphanPaths).not.toContain("app/Policies/OrderPolicy.php");
      expect(orphanPaths).not.toContain(
        "database/migrations/2026_01_01_000000_create_orders.php",
      );

      const auditRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({ action: "audit_architecture", format: "json" }),
        root,
      );
      const audit = JSON.parse(auditRes.content[0]!.text);

      expect(audit.summary.over_exposed_domains).toBe(0);
      expect(audit.hygiene_audit.dead_exports_count).toBe(0);

      const driftIssues = audit.hygiene_audit.boundary_drift as Array<{
        file: string;
        issue: string;
      }>;
      expect(
        driftIssues.some(
          (d) =>
            d.file.endsWith("GlobalHandledController.php") &&
            d.issue === "missing_error_handling",
        ),
      ).toBe(false);
      expect(
        driftIssues.some(
          (d) =>
            d.file.endsWith("SwallowController.php") &&
            d.issue === "swallowed_error",
        ),
      ).toBe(true);

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
