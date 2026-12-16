import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { evaluateBoundary } from "../../src/core/boundary/audit.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { TopologyDetector } from "../../src/core/discovery/topology-detector.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { SEMANTIC_FINGERPRINT } from "../../src/core/parser/semantic-revision.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { MapToolSchema, SymbolToolSchema } from "../../src/mcp/schemas.ts";
import { handleMapTool } from "../../src/mcp/tools/map.ts";
import { handleTraceVerticalSlice } from "../../src/mcp/tools/slice.ts";
import { handleSymbolTool } from "../../src/mcp/tools/symbol.ts";

const cleanupRoots: string[] = [];

function createTempWorkspace(): {
  root: string;
  put: (rel: string, content: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), "septum-audit060-"));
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
    const dir = cleanupRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("0.6.0 Pre-Publish Audit Remediation", () => {
  it("1. septum_map summary overview attaches policy_status, violation_reason, and violation_count on domain edges", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"summary-policy-fixture"}\n');
    put("src/shared/util.ts", "export const a = 1;\nexport const b = 2;\n");
    put("src/core/logic.ts", "export const coreFn = () => 42;\n");
    put("src/extra/helper.ts", "export const help = () => 99;\n");
    put(
      "src/app/entry.ts",
      [
        "import { a } from '../shared/util.ts';",
        "import { coreFn } from '../core/logic.ts';",
        "import { help } from '../extra/helper.ts';",
        "export const out = a + coreFn() + help();",
      ].join("\n") + "\n",
    );
    put(
      "src/app/second.ts",
      "import { coreFn } from '../core/logic.ts';\nexport const out2 = coreFn();\n",
    );

    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.settings.enforcement = "strict";
      config.domains = {
        shared: {
          root: "src/shared",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        core: {
          root: "src/core",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        extra: {
          root: "src/extra",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        app: {
          root: "src/app",
          allowed_dependencies: ["shared"],
          forbidden_dependencies: ["core"],
          archetypes: {},
        },
      };

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      const summaryRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          dependency_granularity: "summary",
          include_analysis: true,
          format: "json",
        }),
        root,
      );
      const summary = JSON.parse(summaryRes.content[0]!.text);

      const appToShared = summary.dependencies.find(
        (d: any) => d.from === "app" && d.to === "shared",
      );
      const appToCore = summary.dependencies.find(
        (d: any) => d.from === "app" && d.to === "core",
      );
      const appToExtra = summary.dependencies.find(
        (d: any) => d.from === "app" && d.to === "extra",
      );

      expect(appToShared).toMatchObject({
        from: "app",
        to: "shared",
        count: 1,
        is_cross_domain: true,
        policy_status: "allowed",
        violation_count: 0,
      });

      expect(appToCore).toMatchObject({
        from: "app",
        to: "core",
        count: 2,
        is_cross_domain: true,
        policy_status: "forbidden",
        violation_count: 2,
      });
      expect(typeof appToCore.violation_reason).toBe("string");

      expect(appToExtra).toMatchObject({
        from: "app",
        to: "extra",
        count: 1,
        is_cross_domain: true,
        policy_status: "forbidden",
        violation_count: 1,
      });
    } finally {
      db.close();
    }
  });

  it("2. septum_map submodule zoom attaches policy_status and violation_count on cross-domain edges", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"submodule-policy-fixture"}\n');
    put("src/core/secret.ts", "export const secret = 1;\n");
    for (let i = 0; i < 26; i++) {
      const sub = i < 13 ? "modA" : "modB";
      put(
        `src/app/${sub}/f${i}.ts`,
        i === 0
          ? "import { secret } from '../../core/secret.ts';\nexport const val0 = secret;\n"
          : `export const val${i} = ${i};\n`,
      );
    }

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
        app: {
          root: "src/app",
          allowed_dependencies: [],
          forbidden_dependencies: ["core"],
          archetypes: {},
        },
      };

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      const res = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          domain: "app",
          include_analysis: true,
          format: "json",
        }),
        root,
      );
      const payload = JSON.parse(res.content[0]!.text);
      expect(payload.submodules?.length).toBeGreaterThan(1);
      const edge = payload.dependencies.find((d: any) => d.to === "core");
      expect(edge).toBeDefined();
      expect(edge.policy_status).toBe("forbidden");
      expect(edge.violation_count).toBe(1);
      expect(edge.is_cross_domain).toBe(true);
    } finally {
      db.close();
    }
  });

  it("3. septum_symbol(locate) returns unified items[] across exact, candidate, and suggestion results while keeping legacy fields", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"locate-items-fixture"}\n');
    put(
      "src/core/alpha.ts",
      "export function uniqueFinder() { return 1; }\nexport function duplicateFn() { return 1; }\n",
    );
    put("src/core/beta.ts", "export function duplicateFn() { return 2; }\n");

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

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      // Exact match
      const exactRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "locate",
          query: "uniqueFinder",
          format: "json",
        }),
        pipeline,
        root,
      );
      const exactPayload = JSON.parse(exactRes.content[0]!.text);
      expect(exactPayload.found).toBe(true);
      expect(exactPayload.exact_symbol?.name).toBe("uniqueFinder");
      expect(exactPayload.items).toHaveLength(1);
      expect(exactPayload.items[0]).toMatchObject({
        name: "uniqueFinder",
        kind: "function",
        file_path: "src/core/alpha.ts",
        start_line: 1,
        end_line: 1,
        match_type: "exact",
      });
      expect(exactPayload.items[0].symbol_ref).toBeDefined();

      // Ambiguous candidate matches
      const ambigRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "locate",
          query: "duplicateFn",
          format: "json",
        }),
        pipeline,
        root,
      );
      const ambigPayload = JSON.parse(ambigRes.content[0]!.text);
      expect(ambigPayload.status).toBe("ambiguous");
      expect(ambigPayload.candidates).toHaveLength(2);
      expect(ambigPayload.items).toHaveLength(2);
      expect(
        ambigPayload.items.every(
          (i: any) => i.match_type === "candidate" && i.start_line >= 1,
        ),
      ).toBe(true);

      // Suggestion fallback on near miss
      const suggestRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "locate",
          query: "uniqueFindr",
          format: "json",
        }),
        pipeline,
        root,
      );
      const suggestPayload = JSON.parse(suggestRes.content[0]!.text);
      expect(suggestPayload.found).toBe(false);
      expect(suggestPayload.suggestions.length).toBeGreaterThan(0);
      expect(suggestPayload.items.length).toBe(
        suggestPayload.suggestions.length,
      );
      expect(suggestPayload.items[0].match_type).toBe("suggestion");
      expect(suggestPayload.items[0].file_path).toBe("src/core/alpha.ts");

      // File wildcard listing mode
      const fileRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "locate",
          query: "*",
          file_path: "src/core/alpha.ts",
          format: "json",
        }),
        pipeline,
        root,
      );
      const filePayload = JSON.parse(fileRes.content[0]!.text);
      expect(filePayload.found).toBe(true);
      expect(filePayload.items).toHaveLength(2);
      expect(filePayload.items[0].match_type).toBe("candidate");
    } finally {
      db.close();
    }
  });

  it("4. TopologyDetector detects sibling fullstack folders (server/, shared/) alongside src/ and evaluateBoundary surfaces unclassified_folders hints", async () => {
    const { root, put } = createTempWorkspace();
    put(
      "package.json",
      '{"name":"fullstack-sibling-fixture","dependencies":{"react":"^19.0.0"}}\n',
    );
    put("src/components/App.tsx", "export const App = () => null;\n");
    put("server/index.ts", "export const start = () => true;\n");
    put("shared/contract.ts", "export type SharedId = string;\n");

    const topology = TopologyDetector.detect(root);
    expect(topology.domains.components?.root).toBe("src/components");
    expect(topology.domains.server?.root).toBe("server");
    expect(topology.domains.shared?.root).toBe("shared");
    expect(topology.domains.components?.allowed_dependencies).toContain(
      "shared",
    );
    expect(topology.domains.server?.allowed_dependencies).toContain("shared");

    // Verify evaluateBoundary attaches unclassified_folders & actionable next hints when an uncovered folder exists
    const { root: bRoot, put: bPut } = createTempWorkspace();
    bPut("package.json", '{"name":"uncovered-hint-fixture"}\n');
    bPut(
      "src/app/main.ts",
      "import { SharedId } from '../../shared/contract.ts';\nexport const id: SharedId = '1';\n",
    );
    bPut("shared/contract.ts", "export type SharedId = string;\n");

    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        app: {
          root: "src/app",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      const pipeline = new IngestionPipeline(repo, bRoot);
      await pipeline.run(config);

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(bRoot, repo),
      );
      const { payload } = await evaluateBoundary(
        evaluator,
        config,
        { scope: "all" },
        repo,
        bRoot,
      );
      expect(payload.status).toBe("unknown");
      const extended = payload as Record<string, any>;
      expect(extended.unclassified_folders).toEqual([
        expect.objectContaining({ path: "shared", file_count: 1 }),
      ]);
      expect(
        extended.next.some(
          (h: string) =>
            h.includes("septum_map(action='register')") &&
            h.includes("septum classify shared <label>"),
        ),
      ).toBe(true);

      // Modular-DDD layout (src/features/*) should also detect sibling server/ and shared/
      const { root: mRoot, put: mPut } = createTempWorkspace();
      mPut("package.json", '{"name":"modular-fullstack-fixture"}\n');
      mPut("src/features/billing/index.ts", "export const bill = () => 1;\n");
      mPut("server/api.ts", "export const api = () => 2;\n");
      mPut("shared/types.ts", "export type ID = string;\n");

      const modularTopology = TopologyDetector.detect(mRoot);
      expect(modularTopology.architectureStyle).toBe("modular-ddd");
      expect(modularTopology.domains.billing?.root).toBe(
        "src/features/billing",
      );
      expect(modularTopology.domains.server?.root).toBe("server");
      expect(modularTopology.domains.shared?.root).toBe("shared");
      expect(modularTopology.domains.server?.allowed_dependencies).toContain(
        "shared",
      );
    } finally {
      db.close();
    }
  });

  it("5. septum_slice enriches chain[] nodes with domain, file_path, and start_line", async () => {
    const { root } = createTempWorkspace();
    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      repo.setMeta("workspace_root", root);
      repo.setMeta("semantic_extractor_revision", SEMANTIC_FINGERPRINT);
      const ordersDomainId = repo.upsertDomain(
        "orders",
        {
          root: "src/orders",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        root,
      );
      repo.upsertFile(
        ordersDomainId,
        "src/orders/controller.ts",
        "controller",
        "h1",
        10,
      );
      repo.upsertFile(
        ordersDomainId,
        "src/orders/service.ts",
        "service",
        "h2",
        10,
      );

      repo.upsertVerticalSlice({
        domain_id: ordersDomainId,
        feature_key: null,
        http_method: "POST",
        route_uri: "/orders",
        route_name: null,
        controller_class: "OrderController",
        action_name: "create",
        controller_file: "src/orders/controller.ts",
        controller_line: 12,
        architecture_style: "express",
        entry_kind: "http_route",
        execution_chain_json: JSON.stringify([
          {
            stage: "controller",
            symbol: "OrderController::create",
            file: "src/orders/controller.ts",
            line: 12,
          },
          {
            stage: "service",
            symbol: "OrderService::submit",
            file: "src/orders/service.ts",
            line: 27,
          },
        ]),
      });

      const config = ConfigLoader.getDefaultConfig();
      const res = await handleTraceVerticalSlice(repo, config, {
        query: "POST /orders",
        format: "json",
      });
      const payload = JSON.parse(res.content[0]!.text);

      expect(payload.status).toBe("success");
      expect(payload.chain).toHaveLength(2);
      expect(payload.chain[0]).toMatchObject({
        stage: "controller",
        symbol: "OrderController::create",
        file: "src/orders/controller.ts",
        file_path: "src/orders/controller.ts",
        line: 12,
        start_line: 12,
        domain: "orders",
      });
      expect(payload.chain[1]).toMatchObject({
        stage: "service",
        symbol: "OrderService::submit",
        file: "src/orders/service.ts",
        file_path: "src/orders/service.ts",
        line: 27,
        start_line: 27,
        domain: "orders",
      });
    } finally {
      db.close();
    }
  });
});
