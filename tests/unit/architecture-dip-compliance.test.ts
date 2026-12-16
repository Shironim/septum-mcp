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

describe("Architecture Fundamentals Phase 2 (audit_architecture & DIP)", () => {
  it("reports 100% DIP compliance for Go consumer-defined interfaces and detects intra-package concrete struct + external pool bindings", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-go-dip-"));
    try {
      mkdirSync(join(root, "internal/auth"), { recursive: true });
      mkdirSync(join(root, "internal/orders"), { recursive: true });

      // Clean Go package using consumer-defined interfaces
      writeFileSync(
        join(root, "internal/auth/auth_handler.go"),
        [
          "package auth",
          "",
          "type AuthService interface {",
          "  Login(user string) error",
          "}",
          "",
          "type AuthHandler struct {",
          "  svc AuthService",
          "}",
          "",
          "func NewAuthHandler(svc AuthService) *AuthHandler {",
          "  return &AuthHandler{svc: svc}",
          "}",
          "",
        ].join("\n"),
      );

      // Messy Go package: Handler holds concrete *OrderRepository (intra-package bypass) + *pgxpool.Pool
      writeFileSync(
        join(root, "internal/orders/order_repo.go"),
        ["package orders", "", "type OrderRepository struct{}", ""].join("\n"),
      );
      writeFileSync(
        join(root, "internal/orders/order_handler.go"),
        [
          "package orders",
          "",
          'import "github.com/jackc/pgx/v5/pgxpool"',
          "",
          "type OrderHandler struct {",
          "  repo *OrderRepository",
          "  pool *pgxpool.Pool",
          "}",
          "",
        ].join("\n"),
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
              patterns: ["*_handler.go"],
              allowed_layers: ["usecase"],
              forbidden_layers: ["repository"],
              forbidden_imports: ["pgx/v5"],
            },
            {
              layer: "repository",
              patterns: ["*_repo.go"],
            },
          ],
        },
        domains: {
          auth: {
            root: "internal/auth",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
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

      // Clean domain ('auth') has 100% DIP compliance
      const authRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "audit_architecture",
          domain: "auth",
          format: "json",
        }),
        root,
      );
      const authAudit = authRes.structuredContent as any;
      expect(authAudit.schema).toBe("septum.architecture_audit.v1");
      expect(authAudit.summary.interface_bindings).toBe(2); // struct field + NewAuthHandler param
      expect(authAudit.summary.concrete_bindings).toBe(0);
      expect(authAudit.summary.dip_compliance_ratio).toBe(1);
      expect(authAudit.detected_pattern).toBe(
        "Clean Layered / Hexagonal (DIP)",
      );

      // Messy domain ('orders') detects intra-package bypass, concrete *pgxpool.Pool, and forbidden_layer_import
      const ordersRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "audit_architecture",
          domain: "orders",
          format: "text",
        }),
        root,
      );
      const ordersAudit = ordersRes.structuredContent as any;
      expect(ordersAudit.summary.forbidden_layer_imports).toBe(1);
      expect(ordersAudit.summary.concrete_bindings).toBe(2);
      expect(ordersAudit.summary.dip_compliance_ratio).toBe(0);
      const findings = ordersAudit.dip_analysis.concrete_findings as any[];
      expect(
        findings.some(
          (f) =>
            f.target_type === "*OrderRepository" &&
            f.intra_package_layer_bypass === true,
        ),
      ).toBe(true);
      expect(
        findings.some(
          (f) =>
            f.target_type === "*pgxpool.Pool" &&
            f.classification === "concrete_external",
        ),
      ).toBe(true);

      const text = ordersRes.content[0]!.text;
      expect(text).toContain("# Septum Architecture Audit [success]");
      expect(text).toContain("## Phased Refactoring Roadmap");
      expect(text).toContain("[Phase 2 | infra_leak]");
      expect(text).toContain("[Phase 3 | dip_decoupling]");
      expect(text).toContain("[intra-package layer bypass]");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("inspects TypeScript class constructors and properties for interface vs concrete class DIP compliance", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-ts-dip-"));
    try {
      mkdirSync(join(root, "src/billing"), { recursive: true });
      writeFileSync(
        join(root, "src/billing/ports.ts"),
        "export interface PaymentGateway { charge(amount: number): Promise<void>; }\n",
      );
      writeFileSync(
        join(root, "src/billing/ledger.ts"),
        "export class ConcreteLedger { record() {} }\n",
      );
      writeFileSync(
        join(root, "src/billing/service.ts"),
        [
          'import type { PaymentGateway } from "./ports.ts";',
          'import { ConcreteLedger } from "./ledger.ts";',
          "export class BillingService {",
          "  constructor(private gw: PaymentGateway, private ledger: ConcreteLedger) {}",
          "}",
        ].join("\n"),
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
          billing: {
            root: "src/billing",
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
      const audit = res.structuredContent as any;
      expect(audit.dip_analysis.languages_inspected).toEqual(["typescript"]);
      expect(audit.summary.interface_bindings).toBe(1);
      expect(audit.summary.concrete_bindings).toBe(1);
      expect(audit.summary.dip_compliance_ratio).toBe(0.5);
      expect(audit.dip_analysis.concrete_findings[0]?.target_type).toBe(
        "ConcreteLedger",
      );
      expect(audit.dip_analysis.concrete_findings[0]?.classification).toBe(
        "concrete_local",
      );

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
