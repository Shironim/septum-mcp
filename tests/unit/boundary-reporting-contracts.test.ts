import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { evaluateBoundary } from "../../src/core/boundary/audit.ts";
import { ImportResolver } from "../../src/core/resolver/import-resolver.ts";
import { handleMapTool } from "../../src/mcp/tools/map.ts";
import { MapToolSchema } from "../../src/mcp/schemas.ts";
import { createSeptumEngine } from "../../src/index.ts";

const cleanupRoots: string[] = [];

function createTempWorkspace(prefix = "septum-v060-"): {
  root: string;
  put: (rel: string, content: string) => void;
  remove: (rel: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanupRoots.push(root);
  const put = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  };
  const remove = (rel: string) => {
    rmSync(join(root, rel), { recursive: true, force: true });
  };
  return { root, put, remove };
}

afterEach(() => {
  while (cleanupRoots.length > 0) {
    const dir = cleanupRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Septum v0.6.0 Audit Improvements", () => {
  it("Slice 1: classifies static non-code asset imports as status='asset' and approves staged/all boundary checks", async () => {
    const { root, put } = createTempWorkspace("septum-assets-");
    put("package.json", '{"name":"asset-fixture"}\n');
    put("src/styles/index.css", "body { margin: 0; }\n");
    put("src/styles/theme.scss", "$fg: #111;\n");
    put("src/assets/logo.svg", "<svg></svg>\n");
    put("src/assets/hero.png", "png-placeholder\n");
    put("src/app/worker.ts", "export const w = 1;\n");
    put(
      "src/app/main.tsx",
      [
        "import '../styles/index.css';",
        "import '../styles/theme.scss';",
        "import logoUrl from '../assets/logo.svg?url';",
        "import hero from '../assets/hero.png';",
        "export const out = [logoUrl, hero];",
      ].join("\n"),
    );

    const resolver = new ImportResolver(root);
    const cssRes = resolver.resolve("../styles/index.css", "src/app/main.tsx");
    expect(cssRes.status).toBe("asset");
    expect(cssRes.reason).toBe("static_asset_import");

    const svgQueryRes = resolver.resolve(
      "../assets/logo.svg?url",
      "src/app/main.tsx",
    );
    expect(svgQueryRes.status).toBe("asset");
    expect(svgQueryRes.reason).toBe("static_asset_import");

    // Code file with bundler query must NOT be misclassified as a static asset
    const workerQueryRes = resolver.resolve(
      "./worker.ts?worker",
      "src/app/main.tsx",
    );
    expect(workerQueryRes.status).not.toBe("asset");

    // Workspace-escaping asset path must still be rejected as outside_workspace
    const escapedAsset = resolver.resolve(
      "../../../../../etc/passwd.css",
      "src/app/main.tsx",
    );
    expect(escapedAsset.status).toBe("unsupported");
    expect(escapedAsset.reason).toBe("outside_workspace");

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.settings.enforcement = "strict";
      config.domains = {
        app: {
          root: "src/app",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      const evaluator = new BoundaryEvaluator(repo);
      const allResult = await evaluateBoundary(
        evaluator,
        config,
        { scope: "all" },
        repo,
        root,
      );
      expect(allResult.payload.status).toBe("approved");
      expect(allResult.payload.violations).toEqual([]);

      // Real git staged audit with .css and .svg?url imports must return approved (not unknown)
      execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: root,
        stdio: "ignore",
      });
      execFileSync("git", ["config", "user.name", "Tester"], {
        cwd: root,
        stdio: "ignore",
      });
      execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });

      const stagedResult = await evaluateBoundary(
        evaluator,
        config,
        { scope: "staged" },
        repo,
        root,
      );
      expect(stagedResult.payload.status).toBe("approved");
      expect(
        (stagedResult.payload as { resolution_issues?: unknown[] })
          .resolution_issues,
      ).toEqual([]);
      expect(stagedResult.payload.violations).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("Slice 2: attaches SSOT policy_status and violation_reason to file-level and domain-level edges", async () => {
    const { root, put } = createTempWorkspace("septum-policy-");
    put("package.json", '{"name":"policy-fixture"}\n');
    put(
      "src/core/math.ts",
      "export const add = (a: number, b: number) => a + b;\n",
    );
    put(
      "src/core/helper.ts",
      "import { add } from './math.ts';\nexport const inc = (n: number) => add(n, 1);\n",
    );
    put(
      "src/ui/widget.ts",
      "import { add } from '../core/math.ts';\nexport const w = add(1, 2);\n",
    );
    put(
      "src/infra/db.ts",
      "import { w } from '../ui/widget.ts';\nimport { inc } from '../core/helper.ts';\nexport const dbVal = [w, inc(1)];\n",
    );

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.settings.enforcement = "warn";
      config.domains = {
        core: {
          root: "src/core",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        ui: {
          root: "src/ui",
          allowed_dependencies: ["core"],
          forbidden_dependencies: [],
          archetypes: {},
        },
        infra: {
          root: "src/infra",
          allowed_dependencies: [],
          forbidden_dependencies: ["ui"],
          archetypes: {},
        },
      };
      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      // File-level edges under warn mode
      const fileRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          dependency_granularity: "file",
          format: "json",
        }),
        root,
      );
      const filePayload = JSON.parse(fileRes.content[0]!.text);
      const edges = filePayload.dependencies as Array<{
        from_file: string;
        to_file: string;
        policy_status: string;
        violation_reason?: string;
      }>;

      const intraEdge = edges.find(
        (e) =>
          e.from_file === "src/core/helper.ts" &&
          e.to_file === "src/core/math.ts",
      );
      expect(intraEdge?.policy_status).toBe("allowed");

      const allowedCross = edges.find(
        (e) =>
          e.from_file === "src/ui/widget.ts" &&
          e.to_file === "src/core/math.ts",
      );
      expect(allowedCross?.policy_status).toBe("allowed");

      const forbiddenCross = edges.find(
        (e) =>
          e.from_file === "src/infra/db.ts" && e.to_file === "src/ui/widget.ts",
      );
      expect(forbiddenCross?.policy_status).toBe("forbidden");
      expect(forbiddenCross?.violation_reason).toContain("strictly forbidden");

      const unconfiguredCross = edges.find(
        (e) =>
          e.from_file === "src/infra/db.ts" &&
          e.to_file === "src/core/helper.ts",
      );
      expect(unconfiguredCross?.policy_status).toBe("unconfigured");
      expect(unconfiguredCross?.violation_reason).toContain("warn mode");

      // In strict mode, unlisted dependency becomes forbidden (matching BoundaryEvaluator)
      config.settings.enforcement = "strict";
      const strictRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          dependency_granularity: "file",
          format: "json",
        }),
        root,
      );
      const strictPayload = JSON.parse(strictRes.content[0]!.text);
      const strictInfraToCore = (
        strictPayload.dependencies as Array<{
          from_file: string;
          to_file: string;
          policy_status: string;
        }>
      ).find(
        (d) =>
          d.from_file === "src/infra/db.ts" &&
          d.to_file === "src/core/helper.ts",
      );
      expect(strictInfraToCore?.policy_status).toBe("forbidden");
    } finally {
      db.close();
    }
  });

  it("Slice 3: computes Tarjan SCC domain/file cycles and orphan files when include_analysis=true", async () => {
    const { root, put } = createTempWorkspace("septum-analysis-");
    put("package.json", '{"name":"analysis-fixture"}\n');
    // 2-file cycle inside alpha
    put(
      "src/alpha/a.ts",
      "import { b } from './b.ts';\nexport const a = () => b();\n",
    );
    put(
      "src/alpha/b.ts",
      "import { a } from './a.ts';\nexport const b = () => a();\n",
    );
    // Type-only mutual imports should NOT create a runtime cycle
    put(
      "src/alpha/types-a.ts",
      "import type { TypeB } from './types-b.ts';\nexport type TypeA = { b?: TypeB };\n",
    );
    put(
      "src/alpha/types-b.ts",
      "import type { TypeA } from './types-a.ts';\nexport type TypeB = { a?: TypeA };\n",
    );
    // Truly unimported non-entrypoint file must be reported as an orphan
    put("src/alpha/orphan.ts", "export const orphanHelper = 42;\n");
    // Entrypoint and cross-domain consumer must NOT be reported as orphans
    put("src/alpha/index.ts", "export { a } from './a.ts';\n");
    put("src/alpha/shared-util.ts", "export const sharedUtil = 1;\n");
    put(
      "src/beta/consumer.ts",
      "import { sharedUtil } from '../alpha/shared-util.ts';\nimport { a } from '../alpha/a.ts';\nexport const c = sharedUtil + (a ? 1 : 0);\n",
    );
    // Cross-domain cycle alpha <-> beta via alpha/back-edge.ts -> beta/consumer.ts
    put(
      "src/alpha/back-edge.ts",
      "import { c } from '../beta/consumer.ts';\nexport const back = c;\n",
    );

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        alpha: {
          root: "src/alpha",
          allowed_dependencies: ["beta"],
          forbidden_dependencies: [],
          archetypes: {},
        },
        beta: {
          root: "src/beta",
          allowed_dependencies: ["alpha"],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      await new IngestionPipeline(repo, root).run(config);

      // Default catalog omits analysis for token efficiency
      const defaultRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          domain: "alpha",
          format: "json",
        }),
        root,
      );
      expect(JSON.parse(defaultRes.content[0]!.text).analysis).toBeUndefined();

      // Opt-in include_analysis returns SCC cycles and true static orphans
      const analysisRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          domain: "alpha",
          include_analysis: true,
          format: "json",
        }),
        root,
      );
      const payload = JSON.parse(analysisRes.content[0]!.text);
      expect(payload.analysis.basis).toBe("static_imports_only");
      expect(payload.analysis.file_cycles).toEqual([
        {
          nodes: ["src/alpha/a.ts", "src/alpha/b.ts"],
          size: 2,
          cross_domain: false,
          cheapest_cut: {
            from: "src/alpha/a.ts",
            to: "src/alpha/b.ts",
            ref_count: 1,
          },
        },
      ]);
      expect(payload.analysis.domain_cycles).toEqual([
        {
          nodes: ["alpha", "beta"],
          size: 2,
          cheapest_cut: { from: "alpha", to: "beta", ref_count: 1 },
        },
      ]);

      const orphanPaths = (
        payload.analysis.orphan_files as Array<{ path: string }>
      ).map((o) => o.path);
      expect(orphanPaths).toContain("src/alpha/orphan.ts");
      expect(orphanPaths).not.toContain("src/alpha/types-a.ts");
      expect(orphanPaths).not.toContain("src/alpha/index.ts");
      expect(orphanPaths).not.toContain("src/alpha/shared-util.ts");
    } finally {
      db.close();
    }
  });

  it("Slice 4: exposes unclassified_folders needing confirmation, persists folder_labels, and prunes empty domains", async () => {
    const { root, put, remove } = createTempWorkspace("septum-classify-");
    put("package.json", '{"name":"classify-fixture"}\n');
    put("src/core/app.ts", "export const app = 1;\n");
    put("src/legacy/old.ts", "export const old = 1;\n");
    put("server/dev-proxy.ts", "export const proxyPort = 3001;\n");
    put("test/smoke.test.ts", "export const t = 1;\n");

    const engine = createSeptumEngine({
      workspacePath: root,
      deferDiscovery: true,
    });
    try {
      await engine.registerDomain({
        domain: "core",
        domain_root: "src/core",
        allowed_dependencies: ["legacy"],
        ingest_now: false,
      });
      await engine.registerDomain({
        domain: "legacy",
        domain_root: "src/legacy",
        ingest_now: false,
      });
      await engine.sync();

      // test/** is ignored by default, while server/ is surfaced as unclassified needing confirmation
      const mapBefore = await engine.map();
      const healthBefore = mapBefore.health as {
        coverage: string;
        reasons: string[];
        unclassified_folders?: Array<{
          path: string;
          file_count: number;
          label: string;
          status: string;
        }>;
      };
      expect(healthBefore.coverage).toBe("partial");
      expect(healthBefore.reasons).toContain("unclassified_folders");
      expect(healthBefore.unclassified_folders).toHaveLength(1);
      expect(healthBefore.unclassified_folders![0]).toMatchObject({
        path: "server",
        file_count: 1,
        label: "unclassified",
        status: "needs_confirmation",
      });

      // Invalid label or escaping path must fail explicitly
      await expect(
        engine.classifyFolder({ path: "../outside", label: "tooling" }),
      ).rejects.toThrow(/escapes workspace boundary/);
      await expect(
        engine.classifyFolder({
          path: "server",
          label: "invalid label with spaces",
        }),
      ).rejects.toThrow();

      // Confirm folder purpose via classifyFolder
      const classified = await engine.classifyFolder({
        path: "server",
        label: "tooling",
        note: "Local dev proxy script",
      });
      expect(classified.status).toBe("classified");
      expect(classified.label).toBe("tooling");

      const mapAfterClassify = await engine.map();
      const healthAfter = mapAfterClassify.health as {
        coverage: string;
        unclassified_folders?: unknown[];
        classified_folders?: Array<{
          path: string;
          label: string;
          note?: string;
          status: string;
        }>;
      };
      expect(healthAfter.coverage).toBe("complete");
      expect(healthAfter.unclassified_folders).toBeUndefined();
      expect(healthAfter.classified_folders).toHaveLength(1);
      expect(healthAfter.classified_folders![0]).toMatchObject({
        path: "server",
        label: "tooling",
        note: "Local dev proxy script",
        status: "confirmed",
      });

      // Removing src/legacy leaves an empty missing_root domain until pruned
      remove("src/legacy");
      await engine.sync();
      const mapWithMissingRoot = await engine.map();
      const domainsBeforePrune = mapWithMissingRoot.domains as Array<{
        name: string;
        root_exists: boolean;
        status: string;
      }>;
      const legacyDomain = domainsBeforePrune.find((d) => d.name === "legacy");
      expect(legacyDomain?.root_exists).toBe(false);
      expect(legacyDomain?.status).toBe("missing_root");

      // sync({ pruneEmpty: true }) removes legacy and cleans core.allowed_dependencies
      const pruneSync = await engine.sync({ pruneEmpty: true });
      expect(pruneSync.ingestion_metrics.pruned_domains).toEqual(["legacy"]);

      const mapAfterPrune = await engine.map();
      const domainsAfterPrune = mapAfterPrune.domains as Array<{
        name: string;
        allowed_dependencies: string[];
      }>;
      expect(domainsAfterPrune.map((d) => d.name)).toEqual(["core"]);
      expect(domainsAfterPrune[0]!.allowed_dependencies).toEqual([]);

      // Removing a folder label reverts coverage back to partial
      const removed = await engine.classifyFolder({
        path: "server",
        remove: true,
      });
      expect(removed.status).toBe("removed");
      const mapReverted = await engine.map();
      expect((mapReverted.health as { coverage: string }).coverage).toBe(
        "partial",
      );
    } finally {
      await engine.close();
    }
  });

  it("Slice 5: dist/index.js programmatic engine executes sync & map cleanly from an arbitrary working directory", async () => {
    const { root, put } = createTempWorkspace("septum-dist-smoke-");
    put("package.json", '{"name":"dist-smoke"}\n');
    put("src/core/index.ts", "export const version = 1;\n");

    const repoRoot = resolve(import.meta.dir, "../..");
    const distEntry = join(repoRoot, "dist/index.js");
    if (!existsSync(distEntry)) {
      execFileSync("bun", ["run", "build:lib"], {
        cwd: repoRoot,
        stdio: "inherit",
      });
    }
    const out = execFileSync(
      "bun",
      [
        "-e",
        `import { createSeptumEngine } from ${JSON.stringify(distEntry)};
         const engine = createSeptumEngine({ workspacePath: ${JSON.stringify(root)}, deferDiscovery: true });
         await engine.registerDomain({ domain: "core", domain_root: "src/core", ingest_now: true });
         const m = await engine.map();
         console.log(JSON.stringify({ rev: m.workspace_revision, status: m.status, domains: m.domains.length }));
         await engine.close();`,
      ],
      { cwd: tmpdir(), encoding: "utf8" },
    ).trim();

    const parsed = JSON.parse(out);
    expect(parsed.status).toBe("success");
    expect(parsed.domains).toBe(1);
    expect(parsed.rev).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
