import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import type { ValidatedSeptumConfig } from "../../src/core/config/schema.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";

describe("BoundaryEvaluator", () => {
  const db = new SeptumDatabase(":memory:");
  const repo = new SeptumRepository(db.raw);
  const evaluator = new BoundaryEvaluator(repo);

  const mockConfig: ValidatedSeptumConfig = {
    version: "1.0",
    settings: {
      enforcement: "strict",
      db_path: ":memory:",
      ignore_patterns: [],
    },
    domains: {
      billing: {
        root: "src/domains/billing",
        description: "Billing domain",
        allowed_dependencies: ["identity"],
        forbidden_dependencies: ["orders"],
        archetypes: {},
      },
      orders: {
        root: "src/domains/orders",
        description: "Orders domain",
        allowed_dependencies: ["billing"],
        forbidden_dependencies: ["identity"],
        archetypes: {},
      },
      identity: {
        root: "src/domains/identity",
        description: "Identity domain",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    },
    features: {
      checkout_flow: {
        domain: "orders",
        description: "Checkout workflow",
        allowed_touchpoints: [
          "src/domains/orders/services/CheckoutService.ts",
          "src/domains/orders/controllers/**",
        ],
        reuse_symbols: ["PaymentService"],
        input_contract: {},
        output_contract: {},
      },
    },
  };

  describe("checkProposedChanges (Import Boundary Rules)", () => {
    it("should block import from an explicitly forbidden domain", () => {
      const violations = evaluator.checkProposedChanges(
        "src/domains/billing/services/PaymentService.ts",
        ["../../orders/OrderProcessor"],
        mockConfig,
      );

      expect(violations.length).toBe(1);
      expect(violations[0].rule).toBe("forbidden_dependency");
      expect(violations[0].source_domain).toBe("billing");
      expect(violations[0].target_domain).toBe("orders");
    });

    it("should block import from an unlisted domain when strict mode is active", () => {
      const violations = evaluator.checkProposedChanges(
        "src/domains/identity/services/UserService.ts",
        ["../../billing/InvoiceService"],
        mockConfig,
      );

      expect(violations.length).toBe(1);
      expect(violations[0].rule).toBe("disallowed_dependency");
      expect(violations[0].source_domain).toBe("identity");
      expect(violations[0].target_domain).toBe("billing");
    });

    it("should approve import from an explicitly allowed domain", () => {
      const violations = evaluator.checkProposedChanges(
        "src/domains/billing/services/PaymentService.ts",
        ["src/domains/identity/User"],
        mockConfig,
      );

      expect(violations.length).toBe(0);
    });

    it("should catch intra-domain circular dependency introduced by proposed_imports", () => {
      const cycleRepo = {
        getAllFiles: () => [
          { path: "src/domains/billing/services/PaymentService.ts" },
          { path: "src/domains/billing/controllers/PaymentController.ts" },
        ],
        getAllDependenciesWithDomains: () => [
          {
            source_file: "src/domains/billing/controllers/PaymentController.ts",
            source_domain: "billing",
            line_number: 1,
            target: "../services/PaymentService",
            statement:
              "import { PaymentService } from '../services/PaymentService';",
            is_external: false,
          },
        ],
      } as unknown as SeptumRepository;

      const cycleEvaluator = new BoundaryEvaluator(cycleRepo);
      const violations = cycleEvaluator.evaluate(
        "src/domains/billing/services/PaymentService.ts",
        ["../controllers/PaymentController"],
        mockConfig,
      );

      expect(violations.some((v) => v.rule === "circular_dependency")).toBe(
        true,
      );
    });

    it("should ignore same-directory barrel re-export cycles (shadcn-vue pattern) while catching cross-dir cycles", () => {
      const barrelRepo = {
        getAllFiles: () => [
          { path: "src/domains/billing/ui/button/index.ts" },
          { path: "src/domains/billing/ui/button/Button.vue" },
        ],
        getAllDependenciesWithDomains: () => [
          {
            source_file: "src/domains/billing/ui/button/index.ts",
            source_domain: "billing",
            line_number: 1,
            target: "./Button.vue",
            statement: "export { default as Button } from './Button.vue';",
            is_external: false,
          },
        ],
      } as unknown as SeptumRepository;

      const barrelEvaluator = new BoundaryEvaluator(barrelRepo);
      const barrelViolations = barrelEvaluator.evaluate(
        "src/domains/billing/ui/button/Button.vue",
        ["."],
        mockConfig,
      );
      expect(
        barrelViolations.some((v) => v.rule === "circular_dependency"),
      ).toBe(false);
    });

    it("should honor config.settings.ignore_patterns when detecting file-level circular dependencies", () => {
      const uiRepo = {
        getAllFiles: () => [
          { path: "src/domains/billing/components/ui/card/Card.vue" },
          { path: "src/domains/billing/components/ui/card/CardHeader.vue" },
        ],
        getAllDependenciesWithDomains: () => [
          {
            source_file:
              "src/domains/billing/components/ui/card/CardHeader.vue",
            source_domain: "billing",
            line_number: 1,
            target: "./Card.vue",
            statement: "import Card from './Card.vue';",
            is_external: false,
          },
        ],
      } as unknown as SeptumRepository;

      const ignoreConfig: ValidatedSeptumConfig = {
        ...mockConfig,
        settings: {
          ...mockConfig.settings,
          ignore_patterns: ["**/components/ui/**"],
        },
      };
      const uiEvaluator = new BoundaryEvaluator(uiRepo);
      const violations = uiEvaluator.evaluate(
        "src/domains/billing/components/ui/card/Card.vue",
        ["./CardHeader.vue"],
        ignoreConfig,
      );
      expect(violations.some((v) => v.rule === "circular_dependency")).toBe(
        false,
      );
    });

    it("allows root project manifest imports (package.json, tsconfig.json) in strict mode while still rejecting unmapped code files", () => {
      const root = mkdtempSync(join(tmpdir(), "septum-strict-manifest-"));
      try {
        mkdirSync(join(root, "src/cli"), { recursive: true });
        mkdirSync(join(root, "unmapped"), { recursive: true });
        writeFileSync(
          join(root, "package.json"),
          '{"name":"fixture","version":"1.0.0"}',
        );
        writeFileSync(join(root, "tsconfig.json"), '{"compilerOptions":{}}');
        writeFileSync(
          join(root, "src/cli/index.ts"),
          'import pkg from "../../package.json"; export const v = pkg.version;',
        );
        writeFileSync(join(root, "unmapped/helper.ts"), "export const h = 1;");

        const localDb = new SeptumDatabase(":memory:");
        try {
          const localRepo = new SeptumRepository(localDb.raw);
          localRepo.setMeta("workspace_root", root);
          localRepo.upsertDomain("cli", { root: "src/cli" }, root);

          const strictConfig: ValidatedSeptumConfig = {
            version: "1.0",
            settings: {
              enforcement: "strict",
              db_path: ":memory:",
              ignore_patterns: [],
            },
            domains: {
              cli: {
                root: "src/cli",
                description: "CLI domain",
                allowed_dependencies: [],
                forbidden_dependencies: [],
                archetypes: {},
              },
            },
          };

          const strictEvaluator = new BoundaryEvaluator(
            localRepo,
            new ModuleResolver(root, localRepo),
          );

          const manifestViolations = strictEvaluator.checkProposedChanges(
            "src/cli/index.ts",
            ["../../package.json", "../../tsconfig.json"],
            strictConfig,
          );
          expect(manifestViolations).toEqual([]);

          const unmappedCodeViolations = strictEvaluator.checkProposedChanges(
            "src/cli/index.ts",
            ["../../unmapped/helper"],
            strictConfig,
          );
          expect(unmappedCodeViolations).toHaveLength(1);
          expect(unmappedCodeViolations[0]?.rule).toBe("unmapped_domain");
          expect(unmappedCodeViolations[0]?.target_domain).toBe("unmapped");
        } finally {
          localDb.close();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
