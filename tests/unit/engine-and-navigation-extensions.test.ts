import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { createSeptumEngine } from "../../src/index.ts";
import { handleMapTool } from "../../src/mcp/tools/map.ts";
import { handleSymbolTool } from "../../src/mcp/tools/symbol.ts";
import { MapToolSchema, SymbolToolSchema } from "../../src/mcp/schemas.ts";

const cleanupRoots: string[] = [];

function createTempWorkspace(): {
  root: string;
  put: (rel: string, content: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), "septum-phase34-"));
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

describe("Fase 3 & 4: workspace_revision, map sync, file-level map graph, read_slice, and createSeptumEngine", () => {
  it("tracks monotonic workspace_revision across syncs, no-op syncs, and domain registration", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"rev-fixture"}\n');
    put(
      "src/core/math.ts",
      "export function add(a: number, b: number) { return a + b; }\n",
    );
    put(
      "src/app/main.ts",
      "import { add } from '../core/math.ts';\nexport const sum = add(1, 2);\n",
    );

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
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
          allowed_dependencies: ["core"],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);

      const rev1 = repo.getWorkspaceRevision();
      expect(rev1).toBeGreaterThanOrEqual(1);

      // No-op sync should preserve the same workspace_revision
      const noopSyncRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({ action: "sync", format: "json" }),
        root,
        undefined,
        pipeline,
      );
      const noopPayload = JSON.parse(noopSyncRes.content[0]!.text);
      expect(noopPayload.status).toBe("synced");
      expect(noopPayload.workspace_revision).toBe(rev1);

      // Modifying a source file + sync must bump workspace_revision
      put(
        "src/core/math.ts",
        "export function add(a: number, b: number) { return a + b + 0; }\n",
      );
      const syncRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({ action: "sync", format: "json" }),
        root,
        undefined,
        pipeline,
      );
      const syncPayload = JSON.parse(syncRes.content[0]!.text);
      expect(syncPayload.workspace_revision).toBe(rev1 + 1);

      // Catalog exposes the latest workspace_revision
      const catRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({ action: "catalog", format: "json" }),
        root,
      );
      const catPayload = JSON.parse(catRes.content[0]!.text);
      expect(catPayload.workspace_revision).toBe(rev1 + 1);
      expect(catPayload.index_status.workspace_revision).toBe(rev1 + 1);

      // Registering a new domain bumps workspace_revision even without ingest_now
      put("src/billing/bill.ts", "export const bill = 1;\n");
      await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "register",
          domain: "billing",
          domain_root: "src/billing",
          ingest_now: false,
          format: "json",
        }),
        root,
      );
      expect(repo.getWorkspaceRevision()).toBe(rev1 + 2);
    } finally {
      db.close();
    }
  });

  it("supports dependency_granularity='file' in septum_map(catalog) with line numbers and intra-domain edges", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"file-graph-fixture"}\n');
    put("src/shared/util.ts", "export const u = 1;\n");
    put("src/app/a.ts", "export const a = 1;\n");
    put(
      "src/app/b.ts",
      "import { a } from './a.ts';\nimport { u } from '../shared/util.ts';\nexport const b = a + u;\n",
    );

    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        app: {
          root: "src/app",
          allowed_dependencies: ["shared"],
          forbidden_dependencies: [],
          archetypes: {},
        },
        shared: {
          root: "src/shared",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      await new IngestionPipeline(repo, root).run(config);

      // Default compact summary omits intra-domain edge a.ts <- b.ts
      const summaryRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          domain: "app",
          verbosity: "compact",
          format: "json",
        }),
        root,
      );
      const summary = JSON.parse(summaryRes.content[0]!.text);
      expect(
        summary.dependencies.some(
          (d: any) => d.from === "src/app/b.ts" && d.to === "src/app/a.ts",
        ),
      ).toBe(false);

      // dependency_granularity='file' includes both intra-domain and cross-domain edges with lines & statements
      const fileGraphRes = await handleMapTool(
        repo,
        config,
        MapToolSchema.parse({
          action: "catalog",
          domain: "app",
          verbosity: "compact",
          dependency_granularity: "file",
          format: "json",
        }),
        root,
      );
      const fileGraph = JSON.parse(fileGraphRes.content[0]!.text);
      expect(fileGraph.dependencies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            from: "src/app/b.ts",
            to: "src/app/a.ts",
            from_file: "src/app/b.ts",
            to_file: "src/app/a.ts",
            from_domain: "app",
            to_domain: "app",
            is_cross_domain: false,
            lines: [1],
          }),
          expect.objectContaining({
            from: "src/app/b.ts",
            to: "src/shared/util.ts",
            from_file: "src/app/b.ts",
            to_file: "src/shared/util.ts",
            from_domain: "app",
            to_domain: "shared",
            is_cross_domain: true,
            lines: [2],
          }),
        ]),
      );
    } finally {
      db.close();
    }
  });

  it("supports septum_symbol(action='read_slice') via symbol_ref and file:start-end with STALE_SOURCE validation", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"slice-io-fixture"}\n');
    put(
      "src/app/service.ts",
      [
        "export function alpha() {",
        "  return 1;",
        "}",
        "export function beta() {",
        "  return 2;",
        "}",
      ].join("\n") + "\n",
    );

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
      await new IngestionPipeline(repo, root).run(config);

      const locateRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "locate",
          query: "beta",
          format: "json",
        }),
        undefined,
        root,
      );
      const locatePayload = JSON.parse(locateRes.content[0]!.text);
      const symbolRef = locatePayload.symbol_ref;
      expect(symbolRef).toBeDefined();

      // 1. Read slice via symbol_ref
      const sliceByRefRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "read_slice",
          symbol_ref: symbolRef,
          format: "json",
        }),
        undefined,
        root,
      );
      const sliceByRef = JSON.parse(sliceByRefRes.content[0]!.text);
      expect(sliceByRef.status).toBe("current");
      expect(sliceByRef.start_line).toBe(4);
      expect(sliceByRef.end_line).toBe(6);
      expect(sliceByRef.text).toContain("export function beta()");

      // 2. Read bounded slice via file_path + start_line + end_line
      const sliceByRangeRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "read_slice",
          file_path: "src/app/service.ts",
          start_line: 1,
          end_line: 3,
          expected_content_hash: sliceByRef.content_hash,
          format: "json",
        }),
        undefined,
        root,
      );
      const sliceByRange = JSON.parse(sliceByRangeRes.content[0]!.text);
      expect(sliceByRange.status).toBe("current");
      expect(sliceByRange.text).toBe(
        "export function alpha() {\n  return 1;\n}",
      );

      // 3. Path traversal is rejected with out_of_scope
      const traversalRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "read_slice",
          file_path: "../../etc/passwd",
          start_line: 1,
          end_line: 2,
          format: "json",
        }),
        undefined,
        root,
      );
      expect(JSON.parse(traversalRes.content[0]!.text).status).toBe(
        "out_of_scope",
      );

      // 4. Modifying file on disk triggers STALE_SOURCE
      put("src/app/service.ts", "export function changed() { return 99; }\n");
      const staleRes = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "read_slice",
          symbol_ref: symbolRef,
          format: "json",
        }),
        undefined,
        root,
      );
      const stalePayload = JSON.parse(staleRes.content[0]!.text);
      expect(stalePayload.status).toBe("stale_source");
      expect(stalePayload.code).toBe("STALE_SOURCE");
    } finally {
      db.close();
    }
  });

  it("provides typed in-process programmatic API via createSeptumEngine()", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"engine-api-fixture"}\n');
    put(
      "src/store/useStore.ts",
      "export const useStore = () => ({ count: 1 });\n",
    );
    put(
      "src/ui/View.tsx",
      "import { useStore } from '../store/useStore.ts';\nexport function View() {\n  const s = useStore();\n  return <div>{s.count}</div>;\n}\n",
    );

    const engine = createSeptumEngine({ workspacePath: root, watch: false });
    try {
      await engine.registerDomain({
        domain: "store",
        domain_root: "src/store",
        allowed_dependencies: [],
        forbidden_dependencies: [],
      });
      await engine.registerDomain({
        domain: "ui",
        domain_root: "src/ui",
        allowed_dependencies: ["store"],
        forbidden_dependencies: [],
      });

      const syncOut = await engine.sync();
      expect(syncOut.status).toBe("synced");
      expect(syncOut.workspace_revision).toBeGreaterThanOrEqual(1);
      expect(await engine.getRevision()).toBe(syncOut.workspace_revision);

      const mapOut = await engine.map({
        domain: "ui",
        dependency_granularity: "file",
      });
      expect(mapOut.status).toBe("success");
      expect(
        (mapOut.dependencies as any[]).some(
          (d) =>
            d.from_file === "src/ui/View.tsx" &&
            d.to_file === "src/store/useStore.ts",
        ),
      ).toBe(true);

      const located = await engine.locateSymbol({ query: "useStore" });
      expect(located.found).toBe(true);
      const ref = located.symbol_ref as any;

      const slice = await engine.readSlice({ symbol_ref: ref });
      expect(slice.status).toBe("current");
      expect(slice.text).toContain("useStore");

      const impact = await engine.symbolImpact({ symbol: "useStore" });
      expect(
        (impact.call_sites as any[]).some(
          (c) => c.file === "src/ui/View.tsx" && c.line === 3,
        ),
      ).toBe(true);

      const boundary = await engine.checkBoundary({ scope: "all" });
      expect(boundary.status).toBe("approved");
    } finally {
      await engine.close();
    }

    await expect(engine.getRevision()).rejects.toThrow("closed");
  });
});
