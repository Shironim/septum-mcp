import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { ensureParserFingerprint } from "../../src/core/ingestion/publish.ts";
import { handleInitCommand } from "../../src/cli/commands/init.ts";

describe("init idempotency and parser fingerprint preservation", () => {
  test("preserveOnMismatch keeps file hashes and slices intact on revision drift", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabaseSchema(db);
      const repo = new SeptumRepository(db);
      const domainId = repo.upsertDomain("routes", {
        root: "routes",
        description: "HTTP routes",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      });
      repo.upsertFile(
        domainId,
        "routes/index.ts",
        "controller",
        "hash-abc",
        10,
        1000,
        200,
      );
      repo.setMeta("parser_revision", "legacy-fingerprint-rev");

      const mismatchPreserved = ensureParserFingerprint(repo, false, true);
      expect(mismatchPreserved).toBe(true);
      expect(repo.getMeta("parser_revision")).toBe("legacy-fingerprint-rev");
      expect(repo.getFileByPath("routes/index.ts")?.content_hash).toBe(
        "hash-abc",
      );

      // Explicit reset (preserveOnMismatch=false) still migrates parser_revision and clears hashes
      const resetPreserved = ensureParserFingerprint(repo, false, false);
      expect(resetPreserved).toBe(false);
      expect(repo.getMeta("parser_revision")).not.toBe(
        "legacy-fingerprint-rev",
      );
      expect(repo.getFileByPath("routes/index.ts")?.content_hash).toBe("");
    } finally {
      db.close();
    }
  });

  test("handleInitCommand preserves existing registered domains when force is false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-init-idempotent-"));
    try {
      mkdirSync(join(dir, ".septum"), { recursive: true });
      mkdirSync(join(dir, "routes"), { recursive: true });
      mkdirSync(join(dir, "lib", "startup"), { recursive: true });
      writeFileSync(
        join(dir, "routes", "health.ts"),
        "export const ok = true;\n",
      );
      writeFileSync(
        join(dir, "lib", "startup", "boot.ts"),
        "export const boot = () => {};\n",
      );

      const dbPath = join(dir, ".septum", "septum.db");
      const db = new Database(dbPath);
      initializeDatabaseSchema(db);
      const repo = new SeptumRepository(db);
      repo.upsertDomain("routes", {
        root: "routes",
        description: "Custom routes domain",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      });
      db.close();

      await handleInitCommand({ cwd: dir, yes: true, force: false });

      const afterDb = new Database(dbPath);
      try {
        const afterRepo = new SeptumRepository(afterDb);
        const names = afterRepo.getAllDomains().map((d) => d.name);
        expect(names).toEqual(["routes"]);
      } finally {
        afterDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
