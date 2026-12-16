import { buildSymbolDetails } from "../../src/core/retrieval/symbol-details.ts";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { handleTraceVerticalSlice } from "../../src/mcp/tools/slice.ts";
import { handleGetDomainCatalog } from "../../src/mcp/tools/map.ts";
import { handleSymbolTool } from "../../src/mcp/tools/symbol.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { SEMANTIC_FINGERPRINT } from "../../src/core/parser/semantic-revision.ts";

describe("Goldilocks Context Repairs Suite", () => {
  let tmpDir: string;
  let db: SeptumDatabase;
  let repo: SeptumRepository;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "septum-goldilocks-"));
    db = new SeptumDatabase(join(tmpDir, ".septum/test.db"));
    repo = new SeptumRepository(db.raw);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("A.1 & A.2: retrieveContext defaults to 16 KB budget and avoids 64 KB default bloat", async () => {
    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      app: {
        root: "src",
        archetypes: {},
        allowed_dependencies: [],
        forbidden_dependencies: [],
      },
    };
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    writeFileSync(
      join(tmpDir, "src/entry.ts"),
      "export function runEntry(id: string) { return id.toUpperCase(); }\n",
    );
    const pipeline = new IngestionPipeline(repo, tmpDir);
    await pipeline.run(config);

    const result = await handleSymbolTool(
      repo,
      config,
      {
        action: "context",
        query: "runEntry",
        file_path: "src/entry.ts",
        format: "json",
      },
      undefined,
      tmpDir,
    );
    const json = JSON.parse(result.content[0]!.text);
    expect(json.status).toBe("success");
    expect(json.budget_bytes).toBe(16 * 1024); // 16 KB default
  });

  it("B.3: getSymbolDetails omits raw relationships dump by default unless includeDependencies: true is passed", () => {
    const domainId = repo.upsertDomain("core", {
      root: "src",
      archetypes: {},
      allowed_dependencies: [],
      forbidden_dependencies: [],
    });
    const fileId = repo.upsertFile(
      domainId,
      "src/service.ts",
      "service",
      "hash1",
      10,
      Date.now(),
      200,
    );
    repo.replaceFileSymbols(fileId, [
      {
        name: "processJob",
        kind: "function",
        signature: "function processJob()",
        visibility: "public",
        line_start: 1,
        line_end: 10,
        line_count: 10,
      },
    ]);
    repo.replaceFileDependencies(fileId, [
      {
        target: "./helper",
        statement: 'import { helper } from "./helper";',
        line_number: 1,
        is_external: false,
      },
    ]);

    // Default inspect (no includeDependencies)
    const defaultDetails = buildSymbolDetails(repo, "processJob", {
      workspaceRoot: tmpDir,
    }) as any;
    expect(defaultDetails).toBeDefined();
    expect(defaultDetails.relationships).toBeUndefined(); // Bloat avoided!
    expect(defaultDetails.connected_files).toBeDefined();

    // Explicit includeDependencies: true
    const withDeps = buildSymbolDetails(repo, "processJob", {
      workspaceRoot: tmpDir,
      includeDependencies: true,
    }) as any;
    expect(withDeps).toBeDefined();
    expect(withDeps.relationships).toBeDefined();
  });

  it("C.2: handleTraceVerticalSlice avoids duplicating full payload in metadata", async () => {
    repo.setMeta("semantic_extractor_revision", SEMANTIC_FINGERPRINT);
    const mockConfig = ConfigLoader.getDefaultConfig();
    repo.upsertVerticalSlice({
      domain_id: null,
      feature_key: null,
      http_method: "GET",
      route_uri: "/ping",
      route_name: "ping",
      controller_class: "PingController",
      action_name: "ping",
      controller_file: "src/ping.ts",
      controller_line: 5,
      architecture_style: "mvc",
      entry_kind: "http_route",
      execution_chain_json: JSON.stringify([
        {
          stage: "ingress",
          symbol: "GET /ping",
          file: "src/routes.ts",
          line: 1,
        },
      ]),
    });

    const result = await handleTraceVerticalSlice(
      repo,
      mockConfig,
      { query: "GET /ping", format: "json" },
      tmpDir,
    );
    expect(result.content[0].type).toBe("text");
    const json = JSON.parse(result.content[0].text);
    expect(json.status).toBe("success");

    // Metadata should be a concise summary, NOT the entire duplicate payload with full chain/summary
    const meta = (result as any).metadata;
    expect(meta).toBeDefined();
    expect(meta.status).toBe("success");
    expect(meta.query).toBe("GET /ping");
    expect(meta.chain).toBeUndefined(); // chain is NOT duplicated in metadata
    expect(meta.summary).toBeUndefined(); // summary is NOT duplicated in metadata
  });
});

it("context resolves same-line targets and invalidates destructured parameter facts", async () => {
  const root = mkdtempSync(join(tmpdir(), "septum-handoff-"));
  const db = new SeptumDatabase(join(root, ".septum/test.db"));
  try {
    const repo = new SeptumRepository(db.raw);
    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      app: {
        root: "src",
        archetypes: {},
        allowed_dependencies: [],
        forbidden_dependencies: [],
      },
    };
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src/main.ts"),
      [
        "function leftOnly() { return 1; }",
        "function rightOnly() { return 2; }",
        "export function left() { return leftOnly(); } export function right() { return rightOnly(); }",
        "function branch(flag: boolean) { [flag] = [false]; return flag ? leftOnly() : rightOnly(); }",
        "function direct(flag: boolean) { flag = false; return flag ? leftOnly() : rightOnly(); }",
        "function unchanged(flag: boolean) { return flag ? leftOnly() : rightOnly(); }",
        "export function destructured() { return branch(true); }",
        "export function assigned() { return direct(true); }",
        "export function known() { return unchanged(true); }",
        "function objectPattern(flag: boolean) { ({ flag } = { flag: false }); return flag ? leftOnly() : rightOnly(); }",
        "export function assignedObject() { return objectPattern(true); }",
        "export function overloaded(x: number): number; export function overloaded(x: number) { return rightOnly() + x; }",
      ].join("\n"),
    );
    await new IngestionPipeline(repo, root).run(config);
    async function names(query: string) {
      const result = await handleSymbolTool(
        repo,
        config,
        { action: "context", query, file_path: "src/main.ts", format: "json" },
        undefined,
        root,
      );
      expect(result.isError).not.toBe(true);
      const data = JSON.parse(result.content[0]!.text);
      return (data.items as Array<{ kind: string; name?: string }>)
        .filter((i) => i.kind === "source")
        .map((i) => i.name);
    }
    expect(await names("destructured")).toContain("rightOnly");
    expect(await names("left")).toContain("leftOnly");
    expect(await names("left")).not.toContain("rightOnly");
    expect(await names("right")).toContain("rightOnly");
    expect(await names("right")).not.toContain("leftOnly");
    expect(await names("assigned")).toContain("rightOnly");
    expect(await names("known")).not.toContain("rightOnly");
    expect(await names("assignedObject")).toContain("rightOnly");
    const ambiguous = await handleSymbolTool(
      repo,
      config,
      {
        action: "context",
        query: "overloaded",
        file_path: "src/main.ts",
        format: "json",
      },
      undefined,
      root,
    );
    const ambiguousData = JSON.parse(ambiguous.content[0]!.text);
    expect(ambiguousData.completeness).not.toBe("complete");
    expect(JSON.stringify(ambiguousData.items ?? [])).not.toContain(
      '"name":"rightOnly"',
    );
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
