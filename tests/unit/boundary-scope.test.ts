import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { handleCheckBoundary } from "../../src/mcp/tools/boundary.ts";
import { BoundaryToolSchema } from "../../src/mcp/schemas.ts";
import * as dependencyAnalysis from "../../src/core/resolver/dependency-analysis.ts";

describe("boundary scope contract", () => {
  let root: string;
  let db: SeptumDatabase;
  let repo: SeptumRepository;
  let evaluator: BoundaryEvaluator;
  let config: ReturnType<typeof ConfigLoader.getDefaultConfig>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "septum-boundary-scope-"));
    mkdirSync(join(root, "src/orders"), { recursive: true });
    mkdirSync(join(root, "src/billing"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(
      join(root, "src/orders/Order.ts"),
      "import { invoice } from '../billing/Invoice';\nexport const total = invoice();\n",
    );
    writeFileSync(
      join(root, "src/orders/Other.ts"),
      "export const other = 1;\n",
    );
    writeFileSync(
      join(root, "src/billing/Invoice.ts"),
      "export function invoice() { return 1; }\n",
    );
    db = new SeptumDatabase(":memory:");
    repo = new SeptumRepository(db.raw);
    config = ConfigLoader.getDefaultConfig();
    config.domains = {
      orders: {
        root: "src/orders",
        allowed_dependencies: [],
        forbidden_dependencies: ["billing"],
        archetypes: {},
      },
      billing: {
        root: "src/billing",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    await new IngestionPipeline(repo, root).run(config);
    evaluator = new BoundaryEvaluator(repo, new ModuleResolver(root, repo));
  });

  afterEach(() => {
    db?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("reuses import evidence while reporting both a known violation and a stale file without imports", async () => {
    const stalePath = "src/orders/Other.ts";
    writeFileSync(join(root, stalePath), "export const other = 2;");
    const collect = spyOn(dependencyAnalysis, "buildImportEvidence");
    const resolveImport = spyOn(evaluator.getResolver(), "resolveImport");
    try {
      const result = await handleCheckBoundary(
        evaluator,
        config,
        { scope: "all", format: "json" },
        repo,
        root,
      );
      const payload = JSON.parse(result.content[0]!.text);
      expect(payload.status).toBe("rejected");
      expect(payload.stale_files).toContain(stalePath);
      expect(payload.violations).toContainEqual(
        expect.objectContaining({ rule: "forbidden_dependency" }),
      );
      expect(collect).toHaveBeenCalledTimes(1);
      expect(resolveImport).not.toHaveBeenCalled();
    } finally {
      collect.mockRestore();
      resolveImport.mockRestore();
    }
  });

  const invalidInputs: Array<[string, Record<string, unknown>]> = [
    ...["all", "staged", "domain"].flatMap(
      (scope) =>
        [
          [
            `${scope} with file_path`,
            {
              scope,
              domain: scope === "domain" ? "orders" : undefined,
              file_path: "src/orders/Order.ts",
            },
          ],
          [
            `${scope} with file_paths`,
            {
              scope,
              domain: scope === "domain" ? "orders" : undefined,
              file_paths: ["src/orders/Order.ts"],
            },
          ],
        ] as Array<[string, Record<string, unknown>]>,
    ),
    ["file without target", { scope: "file" }],
    ["file with empty targets", { scope: "file", file_paths: [] }],
    ["blank file_path", { file_path: "   " }],
    ["blank batch target", { file_paths: ["src/orders/Order.ts", " "] }],
    ["domain without domain name", { scope: "domain" }],
    [
      "file scope without target even with domain",
      { scope: "file", domain: "orders" },
    ],
    [
      "staged flag with file target",
      { staged: true, file_path: "src/orders/Order.ts" },
    ],
    ["staged flag conflicting with all", { staged: true, scope: "all" }],
    ["all with domain filter", { scope: "all", domain: "orders" }],
    [
      "two competing target fields",
      { file_path: "src/orders/Order.ts", file_paths: ["src/orders/Other.ts"] },
    ],
    [
      "proposed imports without target",
      { proposed_imports: ["../billing/Invoice"] },
    ],
    [
      "staged with proposed imports",
      { scope: "staged", proposed_imports: ["../billing/Invoice"] },
    ],
  ];

  for (const [name, args] of invalidInputs) {
    it(`rejects ${name} instead of checking a different scope`, async () => {
      await expect(
        handleCheckBoundary(evaluator, config, args as any, repo, root),
      ).rejects.toThrow();
    });
  }

  for (const args of [
    { scope: "domain", domain: "missing" },
    { scope: "staged", domain: "missing" },
    { file_path: "src/orders/Order.ts", domain: "missing" },
  ]) {
    it(`does not approve unknown domain for ${args.scope ?? "file"} scope`, async () => {
      await expect(
        handleCheckBoundary(evaluator, config, args as any, repo, root),
      ).rejects.toThrow(/domain/i);
    });
  }

  it("keeps a default whole-repository audit", async () => {
    const result = await handleCheckBoundary(
      evaluator,
      config,
      { format: "json" },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.scope).toBe("all");
    expect(payload.status).toBe("rejected");
    expect(payload.violations[0].rule).toBe("forbidden_dependency");
  });

  it("reports an inconclusive audit when synchronization completed with no domain policy", async () => {
    repo.pruneDomainsNotIn([]);
    const result = await handleCheckBoundary(
      evaluator,
      { ...config, domains: {} },
      { scope: "all", format: "json" },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.status).toBe("unknown");
    expect(payload.total_domains_checked).toBe(0);
  });

  it("reports an inconclusive domain audit when the entire file index is empty", async () => {
    repo.pruneDomainsNotIn([]);
    repo.upsertDomain("orders", config.domains.orders!);
    const result = await handleCheckBoundary(
      evaluator,
      config,
      { scope: "domain", domain: "orders", format: "json" },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.status).toBe("unknown");
    expect(payload.message).toContain("0 indexed files");
  });

  it("rejects forbidden imports through inherited and middle-wildcard aliases", async () => {
    mkdirSync(join(root, "configs"), { recursive: true });
    mkdirSync(join(root, "configs/billing"), { recursive: true });
    mkdirSync(join(root, "billing"), { recursive: true });
    writeFileSync(
      join(root, "configs/billing/Invoice.ts"),
      "export const invoice = 1;\n",
    );
    writeFileSync(
      join(root, "billing/Invoice.ts"),
      "export const invoice = 2;\n",
    );
    config.domains.billing.root = "configs/billing";
    for (const [alias, tsconfig] of [
      ["@x/Invoice", { extends: "./configs/base.json" }],
      [
        "@pkg/billing/Invoice",
        {
          compilerOptions: {
            baseUrl: ".",
            paths: { "@pkg/*/Invoice": ["configs/*/Invoice"] },
          },
        },
      ],
    ] as const) {
      writeFileSync(
        join(root, "configs/base.json"),
        JSON.stringify({
          compilerOptions: { baseUrl: ".", paths: { "@x/*": ["billing/*"] } },
        }),
      );
      writeFileSync(join(root, "tsconfig.json"), JSON.stringify(tsconfig));
      writeFileSync(
        join(root, "src/orders/Order.ts"),
        `import { invoice } from '${alias}';\nexport const total = invoice;\n`,
      );
      await new IngestionPipeline(repo, root).run(config, {
        verifyContent: true,
      });
      const result = await handleCheckBoundary(
        evaluator,
        config,
        { scope: "all", format: "json" },
        repo,
        root,
      );
      const payload = JSON.parse(result.content[0].text);
      expect(payload.status).toBe("rejected");
      expect(
        payload.violations.some(
          (violation: any) => violation.target_domain === "billing",
        ),
      ).toBe(true);
    }
  });

  it("honors baseUrl and missing explicit paths in full, staged and proposed checks", async () => {
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(
      0,
    );
    writeFileSync(join(root, "Invoice.ts"), "export const invoice = 1;\n");
    for (const [alias, tsconfig, expected] of [
      [
        "Invoice",
        { compilerOptions: { baseUrl: "./src/billing" } },
        "rejected",
      ],
      [
        "@/billing/Invoice",
        { compilerOptions: { baseUrl: ".", paths: { "@/*": ["missing/*"] } } },
        "unknown",
      ],
    ] as const) {
      writeFileSync(join(root, "tsconfig.json"), JSON.stringify(tsconfig));
      writeFileSync(
        join(root, "src/orders/Order.ts"),
        `import { invoice } from '${alias}';\nexport const total = invoice;\n`,
      );
      await new IngestionPipeline(repo, root).run(config, {
        verifyContent: true,
      });
      expect(
        Bun.spawnSync(["git", "add", "src", "tsconfig.json", "Invoice.ts"], {
          cwd: root,
        }).exitCode,
      ).toBe(0);
      for (const args of [
        { scope: "all", format: "json" },
        { scope: "staged", format: "json" },
        {
          file_path: "src/orders/Order.ts",
          proposed_imports: [alias],
          format: "json",
        },
      ]) {
        const result = await handleCheckBoundary(
          evaluator,
          config,
          args as any,
          repo,
          root,
        );
        expect(JSON.parse(result.content[0].text).status).toBe(expected);
      }
    }
  });

  it("keeps an implicit file preflight and its proposed imports", async () => {
    const result = await handleCheckBoundary(
      evaluator,
      config,
      {
        file_path: "src/orders/Other.ts",
        proposed_imports: ["../billing/Invoice"],
        format: "json",
      },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.file).toBe("src/orders/Other.ts");
    expect(payload.status).toBe("rejected");
    expect(payload.violations[0].rule).toBe("forbidden_dependency");
  });

  it("keeps batch file preflight", async () => {
    const result = await handleCheckBoundary(
      evaluator,
      config,
      {
        scope: "file",
        file_paths: ["src/orders/Order.ts", "src/orders/Other.ts"],
        proposed_imports: ["../billing/Invoice"],
        format: "json",
      },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.status).toBe("rejected");
    expect(payload.total_checked).toBe(2);
    expect(
      payload.results.every((entry: any) => entry.status === "rejected"),
    ).toBe(true);
  });

  it("keeps implicit domain audit and canonicalizes domain case", async () => {
    const result = await handleCheckBoundary(
      evaluator,
      config,
      { domain: "ORDERS", format: "json" },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.scope).toBe("domain");
    expect(payload.domain).toBe("orders");
    expect(payload.status).toBe("rejected");
  });

  it("preserves staged scope with a domain filter and audits Git blobs", async () => {
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(
      0,
    );
    expect(Bun.spawnSync(["git", "add", "src"], { cwd: root }).exitCode).toBe(
      0,
    );
    writeFileSync(
      join(root, "src/orders/Order.ts"),
      "export const total = 1;\n",
    );
    await new IngestionPipeline(repo, root).run(config);
    const result = await handleCheckBoundary(
      evaluator,
      config,
      { scope: "staged", domain: "orders", format: "json" },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.scope).toBe("staged");
    expect(payload.status).toBe("rejected");
    expect(payload.violations[0].rule).toBe("forbidden_dependency");
  });

  it("supports the legacy staged boolean with a domain filter", () => {
    const args = BoundaryToolSchema.parse({ staged: true, domain: "orders" });
    expect(args.scope).toBe("staged");
  });

  it("keeps bare-string and file-path aliases", () => {
    expect(BoundaryToolSchema.parse("src/orders/Order.ts").file_path).toBe(
      "src/orders/Order.ts",
    );
    expect(
      BoundaryToolSchema.parse({ filePath: "src/orders/Order.ts" }).file_path,
    ).toBe("src/orders/Order.ts");
  });

  it("does not hide unsupported files when a domain filter uses different case", async () => {
    repo.setMeta("unsupported_files", '["src/orders/unsupported.rs"]');
    const result = await handleCheckBoundary(
      evaluator,
      config,
      { domain: "ORDERS", format: "json" },
      repo,
      root,
    );
    const payload = JSON.parse(result.content[0].text);
    expect(payload.status).toBe("unknown");
    expect(payload.unsupported_files).toEqual(["src/orders/unsupported.rs"]);
  });

  it("reports explicit non-source staged messages in check --staged for .gitignore and manifest-only commits", () => {
    const cli = join(import.meta.dir, "../../bin/septum.ts");
    const diskDb = new SeptumDatabase(join(root, ".septum/septum.db"));
    try {
      const diskRepo = new SeptumRepository(diskDb.raw);
      diskRepo.upsertDomain("orders", config.domains.orders!, root);
      diskRepo.upsertDomain("billing", config.domains.billing!, root);
    } finally {
      diskDb.close();
    }
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(
      0,
    );
    expect(
      Bun.spawnSync(["git", "config", "user.email", "test@example.com"], {
        cwd: root,
      }).exitCode,
    ).toBe(0);
    expect(
      Bun.spawnSync(["git", "config", "user.name", "Test"], { cwd: root })
        .exitCode,
    ).toBe(0);
    writeFileSync(
      join(root, "src/orders/Order.ts"),
      "export const total = 1;\n",
    );
    expect(Bun.spawnSync(["git", "add", "src"], { cwd: root }).exitCode).toBe(
      0,
    );
    expect(
      Bun.spawnSync(["git", "commit", "-qm", "init"], { cwd: root }).exitCode,
    ).toBe(0);

    // 1. Pure non-code commit (.gitignore only)
    writeFileSync(join(root, ".gitignore"), ".septum/\n");
    expect(
      Bun.spawnSync(["git", "add", ".gitignore"], { cwd: root }).exitCode,
    ).toBe(0);
    const skipRes = Bun.spawnSync(["bun", "run", cli, "check", "--staged"], {
      cwd: root,
    });
    expect(skipRes.exitCode).toBe(0);
    expect(skipRes.stdout.toString()).toContain(
      "No source files staged; boundary check skipped.",
    );

    // 2. Manifest-only commit (package.json, bun.lock, .gitignore) with a pre-existing unresolved import in repo
    writeFileSync(
      join(root, "src/orders/Order.ts"),
      "import x from 'undeclared-pkg';\nexport const total = x;\n",
    );
    expect(
      Bun.spawnSync(["git", "add", "src/orders/Order.ts"], { cwd: root })
        .exitCode,
    ).toBe(0);
    expect(
      Bun.spawnSync(["git", "commit", "-qm", "add unresolved"], { cwd: root })
        .exitCode,
    ).toBe(0);

    writeFileSync(join(root, "package.json"), '{"name":"fixture"}\n');
    writeFileSync(join(root, "bun.lock"), "{}\n");
    expect(
      Bun.spawnSync(["git", "add", "package.json", "bun.lock", ".gitignore"], {
        cwd: root,
      }).exitCode,
    ).toBe(0);
    const manifestRes = Bun.spawnSync(
      ["bun", "run", cli, "check", "--staged"],
      { cwd: root },
    );
    expect(manifestRes.exitCode).toBe(0);
    const manifestStderr = manifestRes.stderr.toString();
    expect(manifestStderr).toContain(
      "No source files staged (config/manifest changed: bun.lock, package.json)",
    );
    expect(manifestStderr).toContain(
      "src/orders/Order.ts 'undeclared-pkg' (package_not_declared)",
    );
  });
});
