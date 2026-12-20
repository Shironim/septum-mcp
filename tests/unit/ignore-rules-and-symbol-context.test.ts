import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { shouldIgnoreSourcePath } from "../../src/core/resources/ignore.ts";
import { inspectSourceContext } from "../../src/core/retrieval/source-context.ts";
import { formatSourceContextAsText } from "../../src/mcp/formatters/compact-text.ts";

describe("Ignore rules, conditional domain policy, and symbol context", () => {
  it("allows Go/general storage/ domain files while ignoring Laravel runtime storage subpaths", () => {
    expect(shouldIgnoreSourcePath("storage/interface.go")).toBe(false);
    expect(shouldIgnoreSourcePath("storage/tsdb/head.go")).toBe(false);
    expect(shouldIgnoreSourcePath("packages/core/storage/store.ts")).toBe(
      false,
    );

    expect(shouldIgnoreSourcePath("storage/framework/views/abc.php")).toBe(
      true,
    );
    expect(shouldIgnoreSourcePath("storage/logs/laravel.log")).toBe(true);
    expect(shouldIgnoreSourcePath("storage/app/private/file.txt")).toBe(true);
    expect(shouldIgnoreSourcePath("storage/debugbar/x.json")).toBe(true);
    expect(shouldIgnoreSourcePath("public/storage/upload.png")).toBe(true);
    expect(shouldIgnoreSourcePath("apps/api/storage/logs/app.log")).toBe(true);
  });

  it("resolves domain from conditional Go package evidence when all files belong to one domain", () => {
    const tmp = mkdtempSync(join(tmpdir(), "septum-prom-fix-"));
    try {
      const db = new Database(":memory:");
      const repo = new SeptumRepository(db);
      const resolver = new ModuleResolver(tmp, repo);
      const config = SeptumConfigSchema.parse({
        project: { name: "prometheus", framework: "generic" },
        domains: {
          promql: { root: "promql", forbidden_dependencies: ["scrape"] },
          scrape: { root: "scrape" },
        },
      });

      const singleDomainConditional = resolver.resolveDomainFromEvidence(
        {
          status: "resolved",
          coverage: "conditional",
          targets: [
            {
              kind: "package",
              files: ["scrape/scrape.go", "scrape/manager.go"],
            },
          ],
          source: {
            target: "github.com/prometheus/prometheus/scrape",
            file: "promql/engine.go",
          },
        } as any,
        config,
      );
      expect(singleDomainConditional).toBe("scrape");

      const mixedWithUnmapped = resolver.resolveDomainFromEvidence(
        {
          status: "resolved",
          coverage: "conditional",
          targets: [
            {
              kind: "package",
              files: ["scrape/scrape.go", "other/helper.go"],
            },
          ],
          source: {
            target: "example/mixed",
            file: "promql/engine.go",
          },
        } as any,
        config,
      );
      expect(mixedWithUnmapped).toBeNull();
      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("formats not_found symbol context cleanly and rejects out-of-workspace file_path", () => {
    const notFoundText = formatSourceContextAsText({
      symbol: "ServeHTTP",
      status: "not_found",
      found: false,
      message: "Symbol 'ServeHTTP' was not found in the deterministic catalog.",
      suggestions: [
        {
          name: "ServeHTTP",
          file_path: "web/api.go",
          exact_range: { start_line: 10, end_line: 20, total_lines: 11 },
        },
      ],
    });
    expect(notFoundText).not.toContain("undefined:?-?");
    expect(notFoundText).toContain("[not_found]");
    expect(notFoundText).toContain("Suggestions");
    expect(notFoundText).toContain("web/api.go:10-20");

    const tmp = mkdtempSync(join(tmpdir(), "septum-prom-scope-"));
    try {
      const db = new Database(":memory:");
      const repo = new SeptumRepository(db);
      const config = SeptumConfigSchema.parse({
        project: { name: "prometheus", framework: "generic" },
        domains: {},
      });
      const res = inspectSourceContext(
        repo,
        config,
        {
          symbol: "root",
          file_path: "../../etc/passwd",
        } as any,
        tmp,
      );
      expect(res.status).toBe("out_of_scope");
      expect(res.found).toBe(false);
      const text = formatSourceContextAsText(res);
      expect(text).toContain("[out_of_scope]");
      expect(text).not.toContain("undefined:?-?");
      db.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
