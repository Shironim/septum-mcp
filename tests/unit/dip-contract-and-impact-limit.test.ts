import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { analyzeContractEncapsulation } from "../../src/core/architecture/contract-analyzer.ts";
import { analyzeDipCompliance } from "../../src/core/architecture/dip-analyzer.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import type { NavigationFile } from "../../src/types/index.ts";

describe("Go contract exclusions, DIP test-file filtering, and impact limit contract", () => {
  it("skips transport_leak for Go RoundTrip method while keeping non-RoundTrip http.Request leaks", () => {
    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);
    const config = SeptumConfigSchema.parse({
      project_name: "go-test",
      domains: {
        scrape: {
          root: "scrape",
          description: "Scrape domain",
          allowed_dependencies: [],
        },
      },
    });

    const domainId = repo.upsertDomain("scrape", config.domains.scrape!);
    const fileId = repo.upsertFile(
      domainId,
      "scrape/scrape.go",
      "service",
      "hash1",
      100,
    );

    repo.replaceFileSymbols(fileId, [
      {
        name: "RoundTrip",
        kind: "method",
        line_start: 10,
        line_end: 20,
        visibility: "public",
        signature:
          "func (t *Transport) RoundTrip(req *http.Request) (*http.Response, error)",
      },
      {
        name: "HandleRaw",
        kind: "method",
        line_start: 25,
        line_end: 35,
        visibility: "public",
        signature: "func (s *Service) HandleRaw(req *http.Request) error",
      },
    ]);

    const navFiles: NavigationFile[] = [
      {
        id: fileId,
        path: "scrape/scrape.go",
        domain: "scrape",
        archetype: "service",
        language: "go",
        line_count: 100,
        content_hash: "hash1",
        symbols_count: 2,
      },
    ];

    const audit = analyzeContractEncapsulation(
      repo,
      config,
      "/tmp/go-test",
      navFiles,
    );

    const leakedNames = audit.leaky_signatures.map((f) => f.symbol);
    expect(leakedNames).not.toContain("RoundTrip");
    expect(leakedNames).toContain("HandleRaw");
    db.close();
  });

  it("excludes *_test.go files from DIP concrete findings", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-dip-test-"));
    try {
      writeFileSync(
        join(dir, "engine_test.go"),
        `package promql
type TestHarness struct {
  eng *Engine
}
`,
      );
      const db = new Database(":memory:");
      initializeDatabaseSchema(db);
      const repo = new SeptumRepository(db);
      const config = SeptumConfigSchema.parse({
        project_name: "dip-test",
        domains: {
          promql: {
            root: ".",
            description: "PromQL",
            allowed_dependencies: [],
          },
        },
      });
      const files: NavigationFile[] = [
        {
          id: 1,
          path: "engine_test.go",
          domain: "promql",
          archetype: "service",
          language: "go",
          line_count: 5,
          content_hash: "h1",
          symbols_count: 1,
        },
      ];

      const summary = await analyzeDipCompliance(repo, config, dir, files);
      expect(summary.concrete_findings).toHaveLength(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
