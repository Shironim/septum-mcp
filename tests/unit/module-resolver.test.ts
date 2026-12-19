import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ValidatedSeptumConfig } from "../../src/core/config/schema.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";

describe("ModuleResolver", () => {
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
    features: {},
  };

  const resolver = new ModuleResolver(process.cwd());

  describe("resolveSourceDomain", () => {
    it("should resolve source domain from relative path", () => {
      const domain = resolver.resolveSourceDomain(
        "src/domains/billing/services/PaymentService.ts",
        mockConfig,
      );
      expect(domain).toBe("billing");
    });

    it("should resolve source domain from path with leading dot-slash", () => {
      const domain = resolver.resolveSourceDomain(
        "./src/domains/orders/controllers/OrderController.ts",
        mockConfig,
      );
      expect(domain).toBe("orders");
    });

    it("should return null for files outside any declared domain", () => {
      const domain = resolver.resolveSourceDomain(
        "src/shared/utils/formatters.ts",
        mockConfig,
      );
      expect(domain).toBeNull();
    });
  });

  describe("resolveTargetDomain", () => {
    it("should resolve relative import from one domain to another", () => {
      const target = resolver.resolveTargetDomain(
        "../billing/services/InvoiceService",
        "src/domains/orders/OrderProcessor.ts",
        mockConfig,
      );
      expect(target).toBe("billing");
    });

    it("should resolve relative import within the same domain", () => {
      const target = resolver.resolveTargetDomain(
        "./services/InvoiceService",
        "src/domains/billing/BillingController.ts",
        mockConfig,
      );
      expect(target).toBe("billing");
    });

    it("should resolve target from direct domain root path", () => {
      const target = resolver.resolveTargetDomain(
        "src/domains/identity/User",
        undefined,
        mockConfig,
      );
      expect(target).toBe("identity");
    });

    it("should return null for third-party libraries", () => {
      const target = resolver.resolveTargetDomain("zod", undefined, mockConfig);
      expect(target).toBeNull();
    });

    it("reloads tsconfig.json path aliases when tsconfig.json changes on disk without revision bump", () => {
      const root = mkdtempSync(join(tmpdir(), "septum-modres-tsconfig-"));
      try {
        mkdirSync(join(root, "src/domains/billing"), { recursive: true });
        mkdirSync(join(root, "src/domains/identity"), { recursive: true });
        mkdirSync(join(root, "src/domains/orders"), { recursive: true });
        writeFileSync(
          join(root, "src/domains/billing/Invoice.ts"),
          "export const inv = 1;",
        );
        writeFileSync(
          join(root, "src/domains/identity/User.ts"),
          "export const user = 1;",
        );
        writeFileSync(
          join(root, "src/domains/orders/Order.ts"),
          "export const ord = 1;",
        );
        writeFileSync(
          join(root, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              baseUrl: ".",
              paths: { "@alias/*": ["src/domains/billing/*"] },
            },
          }),
        );

        const repoStub = { getWorkspaceRevision: () => 1 };
        const diskResolver = new ModuleResolver(root, repoStub);
        expect(
          diskResolver.resolveTargetDomain(
            "@alias/Invoice",
            "src/domains/orders/Order.ts",
            mockConfig,
          ),
        ).toBe("billing");

        // Update tsconfig.json to point @alias/* to identity without bumping workspace_revision
        writeFileSync(
          join(root, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              baseUrl: ".",
              paths: { "@alias/*": ["src/domains/identity/*"] },
            },
          }),
        );

        expect(
          diskResolver.resolveTargetDomain(
            "@alias/User",
            "src/domains/orders/Order.ts",
            mockConfig,
          ),
        ).toBe("identity");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});
