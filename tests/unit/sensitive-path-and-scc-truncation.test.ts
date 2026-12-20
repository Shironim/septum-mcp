import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { isSensitiveSourcePath } from "../../src/core/resolver/path-resolver.ts";
import { readSourceSlice } from "../../src/core/retrieval/source-context.ts";
import { formatMapAsText } from "../../src/mcp/formatters/compact-text.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderBoundaryAudit } from "../../src/mcp/tools/boundary.ts";
import { evaluateBoundary } from "../../src/core/boundary/audit.ts";

describe("sensitive source path guard, SCC truncation, and budget scope preservation", () => {
  test("blocks .git internals and credentialed .env files while allowing safe templates", () => {
    expect(isSensitiveSourcePath(".git/config")).toBe(true);
    expect(isSensitiveSourcePath("sub/.git/HEAD")).toBe(true);
    expect(isSensitiveSourcePath(".env")).toBe(true);
    expect(isSensitiveSourcePath(".env.local")).toBe(true);
    expect(isSensitiveSourcePath("apps/api/.env.production")).toBe(true);
    expect(isSensitiveSourcePath(".env.example")).toBe(false);
    expect(isSensitiveSourcePath(".env.sample")).toBe(false);
    expect(isSensitiveSourcePath(".env.template")).toBe(false);
    expect(isSensitiveSourcePath("src/config.ts")).toBe(false);
  });

  test("readSourceSlice refuses .git/config and .env with out_of_scope", () => {
    const root = mkdtempSync(join(tmpdir(), "septum-sec-"));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(
        join(root, ".git", "config"),
        "[core]\n\trepositoryformatversion = 0\n",
      );
      writeFileSync(join(root, ".env"), "SECRET=token\n");
      const db = new Database(":memory:");
      initializeDatabaseSchema(db);
      const repo = new SeptumRepository(db);

      expect(
        readSourceSlice(
          repo,
          { file_path: ".git/config", start_line: 1, end_line: 2 },
          root,
        ).status,
      ).toBe("out_of_scope");
      expect(
        readSourceSlice(
          repo,
          { file_path: ".env", start_line: 1, end_line: 1 },
          root,
        ).status,
      ).toBe("out_of_scope");

      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("formatMapAsText truncates large SCC node lists", () => {
    const nodes = Array.from({ length: 25 }, (_, i) => `pkg/mod_${i}.py`);
    const output = formatMapAsText({
      status: "ok",
      domains: [],
      analysis: {
        basis: "static_imports_only",
        accounting: {
          total_domain_cycles: 0,
          total_file_cycles: 1,
          total_orphan_files: 0,
        },
        domain_cycles: [],
        file_cycles: [
          {
            nodes,
            cheapest_cut: { from: nodes[0]!, to: nodes[1]!, ref_count: 1 },
          },
        ],
        orphan_files: [],
      },
    });
    expect(output).toContain("pkg/mod_7.py");
    expect(output).not.toContain("pkg/mod_8.py");
    expect(output).toContain("(+17 more, SCC of 25 files)");
  });

  test("renderBoundaryAudit preserves scope on BUDGET_RESPONSE_TOO_LARGE", () => {
    const res = renderBoundaryAudit(
      {
        kind: "evaluated",
        payload: {
          status: "rejected",
          scope: "all",
          enforcement_mode: "strict",
          total_violations: 5,
          message: "x".repeat(600),
          violations: [],
        },
      } as any,
      100,
      "text",
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent?.scope).toBe("all");
    expect(res.content[0]?.text).toContain("# Septum Boundary: all [unknown]");
  });

  test("evaluateBoundary rejects path traversal and sensitive files as out_of_scope before domain lookup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-boundary-oos-"));
    try {
      const config = {
        settings: { enforcement: "strict" },
        domains: {},
      } as any;
      const traversal = await evaluateBoundary(
        {} as any,
        config,
        { file_path: "../../../../etc/passwd", proposed_imports: ["./foo"] },
        undefined,
        dir,
      );
      expect(traversal.payload.status).toBe("out_of_scope");
      expect(traversal.payload.message).toContain("escapes workspace root");

      const envLocal = await evaluateBoundary(
        {} as any,
        config,
        { file_path: ".env.local", proposed_imports: ["./foo"] },
        undefined,
        dir,
      );
      expect(envLocal.payload.status).toBe("out_of_scope");
      expect(envLocal.payload.message).toContain("sensitive VCS/environment");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
