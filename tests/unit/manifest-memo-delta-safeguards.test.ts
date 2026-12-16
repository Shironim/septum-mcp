import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { analyzeUnusedManifestDependencies } from "../../src/core/architecture/manifest-hygiene.ts";
import { AuditFileCache } from "../../src/core/architecture/audit-cache.ts";
import { analyzeRiskSignals } from "../../src/core/architecture/risk-signal-analyzer.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { tryRunDeltaSync } from "../../src/core/ingestion/delta-sync.ts";
import { buildImportEvidence } from "../../src/core/resolver/dependency-analysis.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Manifest hygiene, ContractShape memoization, and delta-sync safeguards", () => {
  it("avoids Composer PSR-4 false positives without installed.json and resolves PSR-4 namespaces when present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-composer-psr4-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "app", "Http"), { recursive: true });
    writeFileSync(
      join(dir, "app", "Http", "Controller.php"),
      "<?php\nnamespace App\\Http;\nuse Illuminate\\Http\\Request;\nclass Controller {}\n",
      "utf-8",
    );
    writeFileSync(
      join(dir, "composer.json"),
      JSON.stringify({
        require: {
          php: "^8.3",
          "laravel/framework": "^11.0",
          "monolog/monolog": "^3.0",
        },
      }),
      "utf-8",
    );

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);
    const config = SeptumConfigSchema.parse({
      version: "1.0",
      domains: {
        app: {
          root: "app",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      },
    });
    const pipeline = new IngestionPipeline(repo, dir);
    await pipeline.run(config);

    // Without vendor/composer/installed.json -> skips composer.json instead of emitting false positives
    expect(analyzeUnusedManifestDependencies(repo, dir)).toEqual([]);

    // With vendor/composer/installed.json -> resolves PSR-4 namespaces accurately
    mkdirSync(join(dir, "vendor", "composer"), { recursive: true });
    writeFileSync(
      join(dir, "vendor", "composer", "installed.json"),
      JSON.stringify({
        packages: [
          {
            name: "laravel/framework",
            autoload: { "psr-4": { "Illuminate\\": "src/Illuminate/" } },
          },
          {
            name: "monolog/monolog",
            autoload: { "psr-4": { "Monolog\\": "src/Monolog/" } },
          },
        ],
      }),
      "utf-8",
    );

    const unused = analyzeUnusedManifestDependencies(repo, dir);
    expect(unused).toEqual([
      {
        manifest: "composer.json",
        ecosystem: "php",
        package_name: "monolog/monolog",
      },
    ]);
  });

  it("memoizes ContractShape extraction per imported file inside analyzeRiskSignals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-risk-memo-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, "src/types.ts"),
      [
        "export interface UserContract {",
        "  id: string;",
        "  name: string;",
        "  email: string;",
        "  role: string;",
        "}",
      ].join("\n"),
      "utf-8",
    );
    const consumerCode = [
      'import type { UserContract } from "./types.ts";',
      "export function copy(u: UserContract) {",
      "  return { id: u.id, name: u.name, email: u.email };",
      "}",
    ].join("\n");
    writeFileSync(join(dir, "src/consumerA.ts"), consumerCode, "utf-8");
    writeFileSync(join(dir, "src/consumerB.ts"), consumerCode, "utf-8");

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);
    const config = SeptumConfigSchema.parse({
      version: "1.0",
      domains: {
        core: {
          root: "src",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      },
    });
    const pipeline = new IngestionPipeline(repo, dir);
    await pipeline.run(config);

    const cache = new AuditFileCache();
    let typesAstRequests = 0;
    const origGetTs = cache.getTsSourceFile.bind(cache);
    cache.getTsSourceFile = (filePath, content) => {
      if (filePath.endsWith("src/types.ts")) typesAstRequests++;
      return origGetTs(filePath, content);
    };

    const allFiles = repo.getAllFiles();
    const evidence = buildImportEvidence(repo.dependencies, dir);

    const consumers = allFiles.filter((f) => !f.path.endsWith("types.ts"));
    const summary = analyzeRiskSignals(config, dir, consumers, evidence, cache);
    expect(summary.partial_contract_copies.length).toBe(2);
    // types.ts is imported by both consumerA & consumerB, but memoized so getTsSourceFile is only called once
    expect(typesAstRequests).toBe(1);
  });

  it("returns null safely from tryRunDeltaSync when uncovered_files metadata is malformed JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-delta-corrupt-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n", "utf-8");

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);
    const config = SeptumConfigSchema.parse({
      version: "1.0",
      domains: {
        core: {
          root: "src",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      },
    });
    const pipeline = new IngestionPipeline(repo, dir);
    await pipeline.run(config);

    repo.setMeta("uncovered_files", "{corrupt-json");
    const corruptResult = await tryRunDeltaSync(
      {
        repo,
        parserEngine: (pipeline as unknown as { parserEngine: never })
          .parserEngine,
        verifiedFiles: new Map(),
        customWorkspaceRoot: dir,
      },
      config,
      dir,
      ["core"],
      repo.getMeta("config_digest") || "",
      {},
      { prevSyncComplete: true },
      performance.now(),
    );
    expect(corruptResult).toBeNull();

    // Also returns null when uncovered_files is valid JSON but not an array
    repo.setMeta("uncovered_files", '{"unexpected":true}');
    const nonArrayResult = await tryRunDeltaSync(
      {
        repo,
        parserEngine: (pipeline as unknown as { parserEngine: never })
          .parserEngine,
        verifiedFiles: new Map(),
        customWorkspaceRoot: dir,
      },
      config,
      dir,
      ["core"],
      repo.getMeta("config_digest") || "",
      {},
      { prevSyncComplete: true },
      performance.now(),
    );
    expect(nonArrayResult).toBeNull();
  });
});
