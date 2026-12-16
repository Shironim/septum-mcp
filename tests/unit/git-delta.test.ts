import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";

const cleanupRoots: string[] = [];
const cleanupDbs: SeptumDatabase[] = [];

function createGitFixture() {
  const root = mkdtempSync(join(tmpdir(), "septum-git-delta-"));
  cleanupRoots.push(root);
  mkdirSync(join(root, "src/core"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(
    join(root, "src/core/a.ts"),
    "export function alpha() { return 1; }\n",
  );
  writeFileSync(
    join(root, "src/core/b.ts"),
    "export function beta() { return 2; }\n",
  );

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  git("add", ".");
  git("commit", "-q", "-m", "init");

  const db = new SeptumDatabase(join(root, ".septum/septum.db"));
  cleanupDbs.push(db);
  const repo = new SeptumRepository(db.raw);
  const pipeline = new IngestionPipeline(repo, root);
  const config = SeptumConfigSchema.parse({
    version: "1.0",
    domains: {
      core: { root: "./src/core" },
    },
  });

  return { root, git, repo, pipeline, config };
}

afterEach(() => {
  for (const db of cleanupDbs.splice(0)) db.close();
  for (const r of cleanupRoots.splice(0))
    rmSync(r, { recursive: true, force: true });
});

describe("septum O(ΔF) git-delta ingestion", () => {
  it("scans only changed/untracked/deleted files on subsequent syncs and catches reverts", async () => {
    const { root, git, repo, pipeline, config } = createGitFixture();

    const first = await pipeline.run(config);
    expect(first.files_scanned).toBe(2);
    expect(first.files_updated).toBe(2);

    // Zero changes -> 0 files scanned via delta path!
    const zeroDelta = await pipeline.run(config);
    expect(zeroDelta.files_scanned).toBe(0);
    expect(zeroDelta.parser_invocations).toBe(0);

    // Modify a.ts, add c.ts, delete b.ts
    writeFileSync(
      join(root, "src/core/a.ts"),
      "export function alphaRenamed() { return 10; }\n",
    );
    writeFileSync(
      join(root, "src/core/c.ts"),
      "export function gamma() { return 3; }\n",
    );
    unlinkSync(join(root, "src/core/b.ts"));

    const delta1 = await pipeline.run(config);
    expect(delta1.files_scanned).toBe(2); // only a.ts and c.ts scanned
    expect(delta1.files_updated).toBe(2);
    expect(repo.getFileByPath("src/core/b.ts")).toBeNull();
    expect(repo.getFileByPath("src/core/c.ts")).not.toBeNull();

    // Revert unstaged changes back to HEAD and remove untracked c.ts
    git("checkout", "--", "src/core/a.ts", "src/core/b.ts");
    unlinkSync(join(root, "src/core/c.ts"));

    const delta2 = await pipeline.run(config);
    expect(delta2.files_scanned).toBe(3); // a.ts, b.ts, c.ts from previousDirtyRelPaths
    expect(repo.getFileByPath("src/core/b.ts")).not.toBeNull();
    expect(repo.getFileByPath("src/core/c.ts")).toBeNull();

    // Subsequent clean sync scans 0 files via delta fast-path
    const cleanAgain = await pipeline.run(config);
    expect(cleanAgain.files_scanned).toBe(0);
    expect(cleanAgain.parser_invocations).toBe(0);
  });

  it("falls back to full scan when critical config changes", async () => {
    const { root, pipeline, config } = createGitFixture();
    await pipeline.run(config);

    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );
    const res = await pipeline.run(config);
    expect(res.files_scanned).toBe(2); // full workspace scan restored
  });
});
