import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SymbolLocator } from "../../src/core/resolver/symbol-locator.ts";
import { analyzeDomainStability } from "../../src/core/architecture/stability-analyzer.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { TopologyDetector } from "../../src/core/discovery/topology-detector.ts";
import { computeContentHash } from "../../src/core/ingestion/hasher.ts";

describe("Septum MCP improvements", () => {
  let db: SeptumDatabase;
  let repo: SeptumRepository;
  let root: string;

  beforeEach(() => {
    db = new SeptumDatabase(":memory:");
    repo = new SeptumRepository(db.raw);
    root = mkdtempSync(join(tmpdir(), "septum-mcp-imp-"));
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("ranks multi-token fuzzy symbol matches ahead of equal-length decoys", () => {
    const domainId = repo.upsertDomain("core", { root: "src" });
    const fileId = repo.upsertFile(
      domainId,
      "src/core/architecture.ts",
      "service",
      computeContentHash("dummy"),
      700,
    );

    const symbols = [
      {
        name: "ArchitectureStyle",
        kind: "type" as const,
        signature: "type ArchitectureStyle = string",
        visibility: "public" as const,
        line_start: 1,
        line_end: 1,
      },
      {
        name: "auditWorkspaceArchitecture",
        kind: "function" as const,
        signature: "function auditWorkspaceArchitecture()",
        visibility: "public" as const,
        line_start: 2,
        line_end: 5,
      },
    ];

    // Add 600 decoys with exact length 17 (same as "auditArchitecture") sharing letters a/u/d/i
    for (let i = 0; i < 600; i++) {
      const suffix = String(i).padStart(4, "0");
      symbols.push({
        name: `audiPlaceholder${suffix}`.slice(0, 17),
        kind: "function" as const,
        signature: `function decoy${suffix}()`,
        visibility: "public" as const,
        line_start: 10 + i,
        line_end: 10 + i,
      });
    }

    repo.replaceFileSymbols(fileId, symbols);

    const locator = new SymbolLocator(repo);
    const result = locator.locate("auditArchitecture");
    expect(result.found).toBe(false);
    expect(result.suggestions.length).toBeGreaterThan(0);
    expect(result.suggestions[0]?.name).toBe("auditWorkspaceArchitecture");
  });

  it("marks single Laravel framework hook SDP violation as advisory (S-05)", () => {
    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      models: {
        root: "app/Models",
        role: "domain",
        include: ["app/Models/**"],
        exclude: [],
        allowed_dependencies: [],
      },
      logging: {
        root: "app/Logging",
        role: "module",
        include: ["app/Logging/**"],
        exclude: [],
        allowed_dependencies: [],
      },
    };

    const files = [
      {
        path: "app/Models/User.php",
        domain: "models",
        role: "model",
        line_count: 50,
        symbol_count: 2,
      },
      {
        path: "app/Logging/ActivityLogTap.php",
        domain: "logging",
        role: "service",
        line_count: 20,
        symbol_count: 1,
      },
    ];
    // models: Ca=10, Ce=1 => I=0.09 ; logging: Ca=1, Ce=1 => I=0.50 (SDP gap > 0.25)
    const edgesSingle = [
      { from: "http", to: "models", count: 10 },
      { from: "models", to: "logging", count: 1 },
      { from: "logging", to: "support", count: 1 },
    ];

    const laravelSingle = analyzeDomainStability(
      repo,
      config,
      files,
      edgesSingle,
      {
        isLaravel: true,
      },
    );
    const singleViolation = laravelSingle.sdp_violations.find(
      (v) => v.source_domain === "models" && v.target_domain === "logging",
    );
    expect(singleViolation).toBeDefined();
    expect(singleViolation?.advisory).toBe(true);
    expect(singleViolation?.advisory_reason).toBe("single_framework_hook");

    const nonLaravel = analyzeDomainStability(
      repo,
      config,
      files,
      edgesSingle,
      {
        isLaravel: false,
      },
    );
    const nonLaravelViolation = nonLaravel.sdp_violations.find(
      (v) => v.source_domain === "models" && v.target_domain === "logging",
    );
    expect(nonLaravelViolation).toBeDefined();
    expect(nonLaravelViolation?.advisory).toBeUndefined();

    const edgesMultiple = [
      { from: "http", to: "models", count: 10 },
      { from: "models", to: "logging", count: 2 },
      { from: "logging", to: "support", count: 2 },
    ];
    const laravelMultiple = analyzeDomainStability(
      repo,
      config,
      files,
      edgesMultiple,
      {
        isLaravel: true,
      },
    );
    const multiViolation = laravelMultiple.sdp_violations.find(
      (v) => v.source_domain === "models" && v.target_domain === "logging",
    );
    expect(multiViolation).toBeDefined();
    expect(multiViolation?.advisory).toBeUndefined();
  });

  it("allows traits in default Laravel domain dependencies (S-06)", () => {
    writeFileSync(join(root, "artisan"), "<?php\n");
    writeFileSync(
      join(root, "composer.json"),
      JSON.stringify({ require: { "laravel/framework": "^11.0" } }),
    );
    for (const dir of [
      "app/Actions",
      "app/Services",
      "app/Http/Controllers",
      "app/Console/Commands",
      "app/Traits",
    ]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "Sample.php"), "<?php\n");
    }

    const result = TopologyDetector.detect(root);
    for (const domainName of ["actions", "services", "http", "console"]) {
      const cfg = result.domains[domainName];
      if (!cfg) continue;
      expect(cfg.allowed_dependencies).toContain("traits");
    }
  });
});
