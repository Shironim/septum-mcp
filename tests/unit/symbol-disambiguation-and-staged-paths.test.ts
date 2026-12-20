import { describe, expect, it } from "bun:test";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { auditStagedFiles } from "../../src/core/boundary/staged-auditor.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { handleSymbolTool } from "../../src/mcp/tools/symbol.ts";
import { SymbolToolSchema } from "../../src/mcp/schemas.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

describe("Bugfix Verifications: 4 Root Cause Fixes", () => {
  it("Bug 1: should allow disambiguating non-unique symbols in symbol impact via file_path and symbol_ref through SymbolToolSchema", async () => {
    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);

    try {
      repo.upsertDomain("core", { root: "src/core" });
      const f1Id = repo.upsertFile(
        1,
        "src/core/parser/a.ts",
        "source",
        "hash-a",
        10,
        100,
        100,
      );
      const f2Id = repo.upsertFile(
        1,
        "src/core/parser/b.ts",
        "source",
        "hash-b",
        10,
        100,
        100,
      );
      const callerId = repo.upsertFile(
        1,
        "src/core/caller.ts",
        "source",
        "hash-c",
        10,
        100,
        100,
      );

      repo.replaceFileSymbols(f1Id, [
        {
          name: "cleanLiteral",
          kind: "function",
          signature: "cleanLiteral(): string",
          visibility: "public",
          line_start: 1,
          line_end: 5,
        },
      ]);
      repo.replaceFileSymbols(f2Id, [
        {
          name: "cleanLiteral",
          kind: "function",
          signature: "cleanLiteral(): string",
          visibility: "public",
          line_start: 1,
          line_end: 5,
        },
      ]);

      // caller.ts only imports cleanLiteral from a.ts
      repo.replaceFileDependencies(callerId, [
        {
          target: "cleanLiteral",
          statement: 'import { cleanLiteral } from "./parser/a"',
          line_number: 1,
          is_external: false,
        },
      ]);

      const config = SeptumConfigSchema.parse({
        domains: { core: { root: "src/core" } },
      });

      // 1. Without file_path: returns ambiguous with 2 candidates
      const rawAmbiguousArgs = {
        action: "impact",
        query: "cleanLiteral",
      };
      const parsedArgs = SymbolToolSchema.parse(rawAmbiguousArgs);
      const ambiguousResult = await handleSymbolTool(repo, config, {
        ...parsedArgs,
        format: "json" as const,
      });
      const parsedAmbiguous = JSON.parse(ambiguousResult.content[0].text);
      expect(parsedAmbiguous.status).toBe("ambiguous");
      expect(parsedAmbiguous.candidates.length).toBe(2);

      // 2. With symbol_ref: passes SymbolToolSchema validation and isolates callers
      const candidateA = parsedAmbiguous.candidates.find(
        (c: any) => c.file_path === "src/core/parser/a.ts",
      );
      const candidateB = parsedAmbiguous.candidates.find(
        (c: any) => c.file_path === "src/core/parser/b.ts",
      );
      expect(candidateA).toBeDefined();
      expect(candidateB).toBeDefined();

      const schemaParsedWithRef = SymbolToolSchema.parse({
        action: "impact",
        symbol_ref: candidateA.symbol_ref,
      });
      const resolvedWithRefResult = await handleSymbolTool(repo, config, {
        ...schemaParsedWithRef,
        format: "json" as const,
      });
      const parsedRefResult = JSON.parse(resolvedWithRefResult.content[0].text);
      expect(parsedRefResult.target_symbol).toBe("cleanLiteral");
      expect(parsedRefResult.found_in_index).toBe(true);
      expect(parsedRefResult.impact_summary.total_dependents).toBe(1);
      expect(parsedRefResult.inbound_callers.length).toBe(1);
      expect(parsedRefResult.inbound_callers[0].file).toBe(
        "src/core/caller.ts",
      );

      // 3. Candidate B (b.ts) must have 0 callers and not leak caller from a.ts!
      const schemaParsedB = SymbolToolSchema.parse({
        action: "impact",
        symbol_ref: candidateB.symbol_ref,
      });
      const resultB = await handleSymbolTool(repo, config, {
        ...schemaParsedB,
        format: "json" as const,
      });
      const parsedB = JSON.parse(resultB.content[0].text);
      expect(parsedB.impact_summary.total_dependents).toBe(0);
      expect(parsedB.inbound_callers.length).toBe(0);

      // 4. Windows backslash path normalization on file_path
      const resolvedWindowsResult = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "impact",
          query: "cleanLiteral",
          file_path: "src\\core\\parser\\a.ts",
          format: "json",
        }),
      );
      const parsedWinResult = JSON.parse(resolvedWindowsResult.content[0].text);
      expect(parsedWinResult.found_in_index).toBe(true);
      expect(parsedWinResult.impact_summary.total_dependents).toBe(1);

      // 5. Non-existent file_path early returns found_in_index: false with 0 dependents
      const nonExistentResult = await handleSymbolTool(
        repo,
        config,
        SymbolToolSchema.parse({
          action: "impact",
          query: "cleanLiteral",
          file_path: "src/core/parser/nonexistent.ts",
          format: "json",
        }),
      );
      const parsedNonExistent = JSON.parse(nonExistentResult.content[0].text);
      expect(parsedNonExistent.found_in_index).toBe(false);
      expect(parsedNonExistent.impact_summary.total_dependents).toBe(0);
      expect(parsedNonExistent.inbound_callers.length).toBe(0);
    } finally {
      db.close();
    }
  });

  it("Bug 4: auditStagedFiles normalizes Windows-style prefix vs git posix output", async () => {
    const parent = mkdtempSync(join(tmpdir(), "septum-staged-win-"));
    const workspace = join(parent, "apps", "backend");
    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);

    try {
      mkdirSync(join(workspace, "src"), { recursive: true });
      mkdirSync(join(parent, "sibling"), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: parent });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: parent });
      execFileSync("git", ["config", "user.email", "test@test.local"], {
        cwd: parent,
      });

      writeFileSync(join(workspace, "src/index.ts"), "export const x = 1;\n");
      writeFileSync(join(parent, "sibling/other.ts"), "export const y = 2;\n");
      execFileSync("git", ["add", "."], { cwd: parent });

      repo.upsertDomain("backend", { root: "src" });
      const config = SeptumConfigSchema.parse({
        domains: { backend: { root: "src" } },
      });
      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(workspace, repo),
      );

      // Running auditStagedFiles from the nested subfolder
      const result = await auditStagedFiles(evaluator, config, workspace, repo);
      expect(result.files).toEqual(["src/index.ts"]);
      expect(result.violations.length).toBe(0);
    } finally {
      db.close();
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
