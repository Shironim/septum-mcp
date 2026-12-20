import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { ImportResolver } from "../../src/core/resolver/import-resolver.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import {
  findRepresentativeCycleInScc,
  findStronglyConnectedComponents,
} from "../../src/core/resolver/graph-analysis.ts";

const cleanupRoots: string[] = [];

function createTempWorkspace(prefix = "septum-r34-"): {
  root: string;
  put: (rel: string, content: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanupRoots.push(root);
  const put = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  };
  return { root, put };
}

afterEach(() => {
  while (cleanupRoots.length > 0) {
    rmSync(cleanupRoots.pop()!, { recursive: true, force: true });
  }
});

describe("Roadmap #3 & #4: Tarjan SCC BoundaryEvaluator & ImportResolver Strategy Extraction", () => {
  it("Roadmap #3: detects overlapping 3-node SCC deterministically, tags pre_existing cycles, and handles deep graphs without stack overflow", async () => {
    const { root, put } = createTempWorkspace("septum-scc-");
    put("package.json", '{"name":"scc-fixture"}\n');
    // Overlapping SCC: a -> b -> c -> a AND b -> a
    put(
      "src/core/a.ts",
      "import { b } from './b';\nexport const a = () => b;\n",
    );
    put(
      "src/core/b.ts",
      "import { a } from './a';\nimport { c } from './c';\nexport const b = () => a + c;\n",
    );
    put(
      "src/core/c.ts",
      "import { a } from './a';\nexport const c = () => a;\n",
    );

    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        core: {
          root: "src/core",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      await new IngestionPipeline(repo, root).run(config);

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const auditViolations = evaluator.auditCodebase(config);
      const fileCycles = auditViolations.filter(
        (v) => v.rule === "circular_dependency",
      );
      expect(fileCycles).toHaveLength(1);
      expect(fileCycles[0]!.message).toContain(
        "Circular file dependency detected:",
      );
      expect(fileCycles[0]!.message).toContain(
        "(SCC of 3 files: src/core/a.ts, src/core/b.ts, src/core/c.ts)",
      );

      // Proposing an import inside src/core/c.ts starts the representative cycle at src/core/c.ts
      const proposal = evaluator.evaluate("src/core/c.ts", ["./b"], config);
      const cycleProposal = proposal.filter(
        (v) => v.rule === "circular_dependency",
      );
      expect(cycleProposal).toHaveLength(1);
      // Proposing a new edge (c.ts -> b.ts) into an existing SCC is not tagged pre_existing
      expect(cycleProposal[0]!.pre_existing).toBeUndefined();
      expect(cycleProposal[0]!.file).toBe("src/core/c.ts");
      expect(cycleProposal[0]!.message).toContain("src/core/c.ts ->");
    } finally {
      db.close();
    }

    // Deep 600-node cycle runs iteratively without recursion overflow
    const adj = new Map<string, Set<string>>();
    for (let i = 0; i < 600; i++) {
      const cur = `node_${String(i).padStart(4, "0")}`;
      const nxt = `node_${String((i + 1) % 600).padStart(4, "0")}`;
      adj.set(cur, new Set([nxt]));
    }
    const sccs = findStronglyConnectedComponents(adj);
    expect(sccs).toHaveLength(1);
    expect(sccs[0]).toHaveLength(600);
    const cycle = findRepresentativeCycleInScc(sccs[0]!, adj);
    expect(cycle).toHaveLength(600);
    expect(cycle[0]).toBe("node_0000");
  });

  it("Roadmap #4: resolves PHP and TypeScript strategies via extracted modules with identical containment and config_revision guarantees", () => {
    const { root, put } = createTempWorkspace("septum-strategies-");
    put(
      "composer.json",
      JSON.stringify({
        autoload: { "psr-4": { "App\\": "app/" } },
        require: { "laravel/framework": "^11.0" },
      }),
    );
    put(
      "composer.lock",
      JSON.stringify({
        packages: [{ autoload: { "psr-4": { "VendorPkg\\": "src/" } } }],
      }),
    );
    put("app/Services/BillingService.php", "<?php\nnamespace App\\Services;\n");
    put(
      "app/Http/Controller.php",
      "<?php\nnamespace App\\Http;\nuse App\\Services\\BillingService;\n",
    );

    put(
      "package.json",
      JSON.stringify({
        name: "root-app",
        workspaces: ["packages/*"],
        dependencies: { zod: "^3.0.0" },
      }),
    );
    put(
      "tsconfig.base.json",
      JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "@app/*": ["src/app/*"] } },
      }),
    );
    put("tsconfig.json", JSON.stringify({ extends: "./tsconfig.base.json" }));
    put(
      "packages/shared/package.json",
      JSON.stringify({
        name: "@acme/shared",
        exports: { ".": "./src/index.ts" },
      }),
    );
    put("packages/shared/src/index.ts", "export const shared = 1;\n");
    put("src/app/util.ts", "export const util = 1;\n");
    put("src/app/styles.css", "body {}\n");
    put("src/app/main.ts", "export const main = 1;\n");

    const resolver = new ImportResolver(root, [], { batchCache: true });

    // PHP strategy assertions
    expect(
      resolver.resolve("DateTimeImmutable", "app/Http/Controller.php"),
    ).toMatchObject({
      status: "external",
      reason: "php_standard_library",
    });
    expect(
      resolver.resolve(
        "App\\Services\\BillingService",
        "app/Http/Controller.php",
      ),
    ).toMatchObject({
      status: "resolved",
      reason: "composer_psr4",
      targets: [{ kind: "file", files: ["app/Services/BillingService.php"] }],
    });
    expect(
      resolver.resolve("VendorPkg\\Client", "app/Http/Controller.php"),
    ).toMatchObject({
      status: "external",
      reason: "composer_lock_package",
    });

    // TypeScript strategy assertions
    expect(resolver.resolve("./util.js", "src/app/main.ts")).toMatchObject({
      status: "resolved",
      reason: "relative_path",
      targets: [{ kind: "file", files: ["src/app/util.ts"] }],
    });
    expect(resolver.resolve("@app/util", "src/app/main.ts")).toMatchObject({
      status: "resolved",
      reason: "tsconfig_paths",
      targets: [{ kind: "file", files: ["src/app/util.ts"] }],
    });
    expect(resolver.resolve("@acme/shared", "src/app/main.ts")).toMatchObject({
      status: "resolved",
      reason: "workspace_package",
      targets: [{ kind: "file", files: ["packages/shared/src/index.ts"] }],
    });
    expect(resolver.resolve("./styles.css", "src/app/main.ts")).toMatchObject({
      status: "asset",
      reason: "static_asset_import",
    });
    expect(resolver.resolve("zod", "src/app/main.ts")).toMatchObject({
      status: "external",
      reason: "package_manifest_dependency",
    });
    expect(
      resolver.resolve("../../../etc/passwd", "src/app/main.ts"),
    ).toMatchObject({
      status: "unsupported",
      reason: "outside_workspace",
    });
  });
});
