import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { registerDomainPolicy } from "../../src/core/config/domain-registration.ts";
import type { ValidatedSeptumConfig } from "../../src/core/config/schema.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { evaluateBoundary } from "../../src/core/boundary/audit.ts";
import { buildNavigation } from "../../src/core/discovery/navigation.ts";
import { formatMapAsText } from "../../src/mcp/formatters/compact-text.ts";

describe("Architecture Fundamentals Phase 1", () => {
  it("persists domain role='composition_root', allows module wiring under strict mode, and respects forbidden_dependencies", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-comp-root-"));
    try {
      mkdirSync(join(root, "internal/app"), { recursive: true });
      mkdirSync(join(root, "internal/sales"), { recursive: true });
      mkdirSync(join(root, "internal/billing"), { recursive: true });
      writeFileSync(
        join(root, "internal/app/container.ts"),
        'import { sell } from "../sales/svc.ts";\nimport { bill } from "../billing/svc.ts";\nexport function wire() { return sell() + bill(); }\n',
      );
      writeFileSync(
        join(root, "internal/sales/svc.ts"),
        "export function sell() { return 1; }\n",
      );
      writeFileSync(
        join(root, "internal/billing/svc.ts"),
        "export function bill() { return 2; }\n",
      );

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      const baseConfig = ConfigLoader.getDefaultConfig();
      baseConfig.settings.enforcement = "strict";

      const appReg = await registerDomainPolicy(
        repo,
        baseConfig,
        { domain: "app", root: "internal/app", role: "composition_root" },
        root,
      );
      expect(appReg.config.role).toBe("composition_root");
      baseConfig.domains.app = appReg.config;

      const salesReg = await registerDomainPolicy(
        repo,
        baseConfig,
        { domain: "sales", root: "internal/sales" },
        root,
      );
      baseConfig.domains.sales = salesReg.config;

      const billingReg = await registerDomainPolicy(
        repo,
        baseConfig,
        { domain: "billing", root: "internal/billing" },
        root,
      );
      baseConfig.domains.billing = billingReg.config;

      const reloaded = ConfigLoader.loadFromRepository(repo);
      expect(reloaded.domains.app?.role).toBe("composition_root");
      expect(reloaded.domains.sales?.role).toBeUndefined();

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(baseConfig);

      const nav = buildNavigation(
        repo,
        { include_analysis: false },
        root,
        baseConfig,
      );
      const appDomain = nav.domains.find((d) => d.name === "app") as any;
      expect(appDomain?.role).toBe("composition_root");
      expect(formatMapAsText(nav as any)).toContain("[role:composition_root]");

      // Composition root can wire sales & billing under strict enforcement
      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const strictAudit = await evaluateBoundary(
        evaluator,
        baseConfig,
        { scope: "all" },
        repo,
        root,
      );
      expect(strictAudit.payload.status).toBe("approved");

      // Explicit forbidden_dependencies still blocks even for composition_root
      baseConfig.domains.app = {
        ...baseConfig.domains.app!,
        forbidden_dependencies: ["billing"],
      };
      const blockedAudit = await evaluateBoundary(
        evaluator,
        baseConfig,
        { scope: "all" },
        repo,
        root,
      );
      expect(blockedAudit.payload.status).toBe("rejected");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces intra-domain layer_policy (layer bypass & forbidden_imports) across external and internal targets", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-layer-policy-"));
    try {
      mkdirSync(join(root, "internal/orders"), { recursive: true });
      writeFileSync(
        join(root, "internal/orders/order_handler.ts"),
        'import { OrderUseCase } from "./order_usecase.ts";\nimport { OrderRepo } from "./order_repo.ts";\nexport class OrderHandler { uc = new OrderUseCase(); repo = new OrderRepo(); }\n',
      );
      writeFileSync(
        join(root, "internal/orders/order_usecase.ts"),
        'import { OrderRepo } from "./order_repo.ts";\nimport { Pool } from "github.com/jackc/pgx/v5";\nexport class OrderUseCase { repo = new OrderRepo(); p = Pool; }\n',
      );
      writeFileSync(
        join(root, "internal/orders/order_repo.ts"),
        "export class OrderRepo {}\n",
      );

      const config: ValidatedSeptumConfig = {
        version: "1.0",
        settings: {
          enforcement: "strict",
          db_path: ".septum/septum.db",
          ignore_patterns: [],
          folder_labels: {},
          layer_policy: [
            {
              layer: "handler",
              patterns: ["*_handler.ts"],
              allowed_layers: ["usecase"],
              forbidden_layers: ["repository"],
            },
            {
              layer: "usecase",
              patterns: ["*_usecase.ts"],
              allowed_layers: ["repository"],
              forbidden_imports: ["pgx/v5", "net/http"],
            },
            {
              layer: "repository",
              patterns: ["*_repo.ts"],
            },
          ],
        },
        domains: {
          orders: {
            root: "internal/orders",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
        },
      };

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      await new IngestionPipeline(repo, root).run(config);

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const audit = await evaluateBoundary(
        evaluator,
        config,
        { scope: "all" },
        repo,
        root,
      );
      expect(audit.payload.status).toBe("rejected");
      const violations = (audit.payload as any).violations as any[];
      expect(
        violations.some(
          (v) =>
            v.rule === "layer_violation" &&
            v.file === "internal/orders/order_handler.ts",
        ),
      ).toBe(true);
      expect(
        violations.some(
          (v) =>
            v.rule === "forbidden_layer_import" &&
            v.file === "internal/orders/order_usecase.ts",
        ),
      ).toBe(true);
      const hints = (audit.payload as any).resolution_hints as string[];
      expect(hints.some((h) => h.includes("layer_policy"))).toBe(true);
      expect(hints.some((h) => h.includes("forbidden import"))).toBe(true);

      // Proposed-import pre-check also catches forbidden external import
      const proposal = await evaluateBoundary(
        evaluator,
        config,
        {
          file_path: "internal/orders/order_usecase.ts",
          proposed_imports: ["net/http"],
          proposed_imports_supplied: true,
        },
        repo,
        root,
      );
      expect(proposal.payload.status).toBe("rejected");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("computes coupling_summary (fan_in, fan_out, instability) and cheapest_cut for SCC cycles in include_analysis=true", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-coupling-cut-"));
    try {
      mkdirSync(join(root, "src/core"), { recursive: true });
      writeFileSync(
        join(root, "src/core/a.ts"),
        'import { b1, b2 } from "./b.ts";\nexport function a1() { return b1() + b2(); }\n',
      );
      writeFileSync(
        join(root, "src/core/b.ts"),
        'import { a1 } from "./a.ts";\nimport { c1 } from "./c.ts";\nexport function b1() { return 1 + c1(); }\nexport function b2() { return a1(); }\n',
      );
      writeFileSync(
        join(root, "src/core/c.ts"),
        "export function c1() { return 3; }\n",
      );

      const config: ValidatedSeptumConfig = {
        version: "1.0",
        settings: {
          enforcement: "warn",
          db_path: ".septum/septum.db",
          ignore_patterns: [],
          folder_labels: {},
          layer_policy: [],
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

      const nav = buildNavigation(
        repo,
        { include_analysis: true },
        root,
        config,
      );
      const analysis = (nav as any).analysis;
      expect(analysis.file_cycles.length).toBe(1);
      expect(analysis.file_cycles[0].cheapest_cut).toBeDefined();
      expect(analysis.coupling_summary?.top_hubs?.length).toBeGreaterThan(0);
      const bHub = analysis.coupling_summary.top_hubs.find(
        (h: any) => h.path === "src/core/b.ts",
      );
      expect(bHub?.fan_in).toBe(1);
      expect(bHub?.fan_out).toBe(2);
      expect(bHub?.instability).toBe(0.67);
      const text = formatMapAsText(nav as any);
      expect(text).toContain("cheapest cut:");
      expect(text).toContain("Top Hubs:");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
