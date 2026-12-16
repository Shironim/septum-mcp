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
import { getOperationCapabilities } from "../../src/core/parser/language-registry.ts";

describe("Multi-language Architecture Capabilities & DIP Analysis", () => {
  it("declares architecture_audit capabilities accurately per language", () => {
    expect(getOperationCapabilities("app.go").architecture_audit).toEqual({
      boundary_and_layers: "partial",
      dip_analysis: "ast_bindings",
      contract_encapsulation: "partial",
    });
    expect(getOperationCapabilities("app.py").architecture_audit).toEqual({
      boundary_and_layers: "partial",
      dip_analysis: "ast_bindings",
      contract_encapsulation: "partial",
    });
    expect(
      getOperationCapabilities("app.rs").architecture_audit.dip_analysis,
    ).toBe("ast_bindings");
    expect(
      getOperationCapabilities("App.java").architecture_audit.dip_analysis,
    ).toBe("ast_bindings");
    expect(
      getOperationCapabilities("App.cs").architecture_audit.dip_analysis,
    ).toBe("ast_bindings");
    expect(
      getOperationCapabilities("App.php").architecture_audit.dip_analysis,
    ).toBe("ast_bindings");

    expect(getOperationCapabilities("app.rb").architecture_audit).toEqual({
      boundary_and_layers: "partial",
      dip_analysis: "unsupported",
      contract_encapsulation: "import_only",
    });
    expect(getOperationCapabilities("app.kt").architecture_audit).toEqual({
      boundary_and_layers: "unsupported",
      dip_analysis: "unsupported",
      contract_encapsulation: "unsupported",
    });
  });

  it("audits DIP compliance across Python, Rust, Java, C#, and PHP", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-multilang-dip-"));
    try {
      mkdirSync(join(root, "py_mod"), { recursive: true });
      mkdirSync(join(root, "rs_mod"), { recursive: true });
      mkdirSync(join(root, "java_mod"), { recursive: true });
      mkdirSync(join(root, "cs_mod"), { recursive: true });
      mkdirSync(join(root, "php_mod"), { recursive: true });

      // Python: Protocol (interface) vs concrete class
      writeFileSync(
        join(root, "py_mod/handler.py"),
        [
          "from typing import Protocol",
          "",
          "class AuthService(Protocol):",
          "    def login(self, user: str) -> bool: ...",
          "",
          "class OrderRepo:",
          "    pass",
          "",
          "class AuthHandler:",
          "    svc: AuthService",
          "    def __init__(self, repo: OrderRepo) -> None:",
          "        self.repo = repo",
          "",
        ].join("\n"),
      );

      // Rust: trait (interface) vs concrete struct
      writeFileSync(
        join(root, "rs_mod/handler.rs"),
        [
          "pub trait AuthService { fn login(&self); }",
          "pub struct OrderRepo {}",
          "pub struct AuthHandler {",
          "    svc: Arc<dyn AuthService>,",
          "    repo: OrderRepo,",
          "}",
          "",
        ].join("\n"),
      );

      // Java: interface vs concrete class
      writeFileSync(
        join(root, "java_mod/AuthHandler.java"),
        [
          "interface AuthService { void login(); }",
          "class OrderRepo {}",
          "public class AuthHandler {",
          "    private final AuthService svc;",
          "    public AuthHandler(OrderRepo repo) {}",
          "}",
          "",
        ].join("\n"),
      );

      // C#: interface vs concrete class
      writeFileSync(
        join(root, "cs_mod/AuthHandler.cs"),
        [
          "public interface IAuthService { void Login(); }",
          "public class OrderRepo {}",
          "public class AuthHandler {",
          "    private readonly IAuthService _svc;",
          "    public AuthHandler(OrderRepo repo) {}",
          "}",
          "",
        ].join("\n"),
      );

      // PHP: interface vs concrete class
      writeFileSync(
        join(root, "php_mod/AuthHandler.php"),
        [
          "<?php",
          "interface AuthService { public function login(): void; }",
          "class OrderRepo {}",
          "class AuthHandler {",
          "    private AuthService $svc;",
          "    public function __construct(private OrderRepo $repo) {}",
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
        },
        domains: {
          py_mod: {
            root: "py_mod",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          rs_mod: {
            root: "rs_mod",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          java_mod: {
            root: "java_mod",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          cs_mod: {
            root: "cs_mod",
            allowed_dependencies: [],
            forbidden_dependencies: [],
            archetypes: {},
          },
          php_mod: {
            root: "php_mod",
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
      const parsed = res.structuredContent as any;
      const dip = parsed.dip_analysis;

      expect(dip.languages_inspected).toEqual([
        "csharp",
        "java",
        "php",
        "python",
        "rust",
      ]);
      expect(dip.interface_bindings).toBe(5);
      expect(dip.concrete_bindings).toBe(5);
      expect(dip.dip_compliance_ratio).toBe(0.5);

      const concreteOwners = dip.concrete_findings.map(
        (f: { file: string; target_type: string }) =>
          `${f.file}:${f.target_type}`,
      );
      expect(concreteOwners).toContain("py_mod/handler.py:OrderRepo");
      expect(concreteOwners).toContain("rs_mod/handler.rs:OrderRepo");
      expect(concreteOwners).toContain("java_mod/AuthHandler.java:OrderRepo");
      expect(concreteOwners).toContain("cs_mod/AuthHandler.cs:OrderRepo");
      expect(concreteOwners).toContain("php_mod/AuthHandler.php:OrderRepo");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
