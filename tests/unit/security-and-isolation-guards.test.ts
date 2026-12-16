import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { evaluateBoundary } from "../../src/core/boundary/audit.ts";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { auditStagedFiles } from "../../src/core/boundary/staged-auditor.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { PARSER_FINGERPRINT } from "../../src/core/parser/language-capabilities.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { retrieveUniversalContext } from "../../src/core/retrieval/universal-context.ts";
import { unlinkOwnedDaemonFiles } from "../../src/mcp/daemon/daemon-server.ts";

const cleanupDirs: string[] = [];

function makeRepo(prefix: string): {
  root: string;
  put: (rel: string, content: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(root);
  execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: root,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test"], {
    cwd: root,
    stdio: "ignore",
  });
  const put = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  };
  return { root, put };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("septum P0 audit regressions", () => {
  it("unlinkOwnedDaemonFiles skips sockPath when draining and preserves replacement pidPath", () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-daemon-own-"));
    cleanupDirs.push(dir);
    const sockPath = join(dir, "daemon.sock");
    const pidPath = join(dir, "daemon.pid");
    writeFileSync(sockPath, "new-sock");
    writeFileSync(pidPath, JSON.stringify({ pid: 999999 }));

    unlinkOwnedDaemonFiles({ sockPath, pidPath }, true, 111111);
    expect(existsSync(sockPath)).toBe(true);
    expect(existsSync(pidPath)).toBe(true);

    writeFileSync(pidPath, JSON.stringify({ pid: 111111 }));
    unlinkOwnedDaemonFiles({ sockPath, pidPath }, false, 111111);
    expect(existsSync(sockPath)).toBe(false);
    expect(existsSync(pidPath)).toBe(false);
  });

  it("auditStagedFiles ignores stale SQLite deps when DB last_synced_git_sha is behind HEAD", async () => {
    const { root, put } = makeRepo("septum-staged-head-");
    put("package.json", '{"name":"staged-head-fixture"}\n');
    put("src/a/a.ts", "import { b } from '../b/b.ts';\nexport const a = b;\n");
    put("src/b/b.ts", "export const b = 1;\n");
    put("src/c/c.ts", "export const c = 1;\n");
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "c0"], { cwd: root, stdio: "ignore" });

    // Sync at C0 (no cycle yet)
    const config = ConfigLoader.getDefaultConfig();
    config.settings.enforcement = "strict";
    config.domains = {
      a: {
        root: "src/a",
        allowed_dependencies: ["b"],
        forbidden_dependencies: [],
        archetypes: {},
      },
      b: {
        root: "src/b",
        allowed_dependencies: ["c"],
        forbidden_dependencies: [],
        archetypes: {},
      },
      c: {
        root: "src/c",
        allowed_dependencies: ["a"],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    const repo = new SeptumRepository(db.raw);
    await new IngestionPipeline(repo, root).run(config);
    expect(repo.getMeta("sync_state")).toBe("complete");

    // Advance HEAD to C1 where b.ts imports c.ts, WITHOUT running septum sync
    put("src/b/b.ts", "import { c } from '../c/c.ts';\nexport const b = c;\n");
    execFileSync("git", ["add", "src/b/b.ts"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "c1-b-imports-c"], {
      cwd: root,
      stdio: "ignore",
    });

    // Stage src/c/c.ts importing src/a/a.ts -> closes cycle a -> b -> c -> a
    put("src/c/c.ts", "import { a } from '../a/a.ts';\nexport const c = a;\n");
    execFileSync("git", ["add", "src/c/c.ts"], { cwd: root, stdio: "ignore" });

    const evaluator = new BoundaryEvaluator(
      repo,
      new ModuleResolver(root, repo),
    );
    const res = await auditStagedFiles(evaluator, config, root, repo);
    expect(res.violations.some((v) => v.rule === "circular_dependency")).toBe(
      true,
    );
    db.close();
  });

  it("auditStagedFiles resolves Go packages on disk even when fast-path is eligible", async () => {
    const { root, put } = makeRepo("septum-staged-go-");
    put("go.mod", "module example.com/app\n\ngo 1.22\n");
    put(
      "internal/core/product.go",
      'package core\n\nfunc FindProduct() string { return "ok" }\n',
    );
    put(
      "internal/api/handler.go",
      'package api\n\nimport "example.com/app/internal/core"\n\nfunc Handle() string { return core.FindProduct() }\n',
    );
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: root,
      stdio: "ignore",
    });

    const config = ConfigLoader.getDefaultConfig();
    config.settings.enforcement = "strict";
    config.domains = {
      core: {
        root: "internal/core",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
      api: {
        root: "internal/api",
        allowed_dependencies: ["core"],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    const repo = new SeptumRepository(db.raw);
    await new IngestionPipeline(repo, root).run(config);

    // Modify and stage only internal/api/handler.go; internal/core/product.go is unchanged
    put(
      "internal/api/handler.go",
      'package api\n\nimport "example.com/app/internal/core"\n\nfunc Handle() string { return core.FindProduct() + "!" }\n',
    );
    execFileSync("git", ["add", "internal/api/handler.go"], {
      cwd: root,
      stdio: "ignore",
    });

    const evaluator = new BoundaryEvaluator(
      repo,
      new ModuleResolver(root, repo),
    );
    const res = await auditStagedFiles(evaluator, config, root, repo);
    expect(res.resolution_issues).toEqual([]);
    expect(res.violations).toEqual([]);
    db.close();
  });

  it("evaluateBoundary(scope='working_tree', snapshot='diff') filters baseline violations", async () => {
    const { root, put } = makeRepo("septum-wt-diff-");
    put("package.json", '{"name":"wt-diff-fixture"}\n');
    put("src/db/repo.ts", "export const dbVal = 1;\n");
    put(
      "src/ui/page.ts",
      "import { dbVal } from '../db/repo.ts';\nexport const p = dbVal;\n",
    );
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "baseline-violation"], {
      cwd: root,
      stdio: "ignore",
    });

    const config = ConfigLoader.getDefaultConfig();
    config.settings.enforcement = "strict";
    config.domains = {
      ui: {
        root: "src/ui",
        allowed_dependencies: [],
        forbidden_dependencies: ["db"],
        archetypes: {},
      },
      db: {
        root: "src/db",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    const repo = new SeptumRepository(db.raw);
    await new IngestionPipeline(repo, root).run(config);
    const evaluator = new BoundaryEvaluator(
      repo,
      new ModuleResolver(root, repo),
    );

    // Save baseline snapshot for "all"
    const saveRes = (
      await evaluateBoundary(
        evaluator,
        config,
        { scope: "all", snapshot: "save", force_baseline: true },
        repo,
        root,
      )
    ).payload as { status: string };
    expect(saveRes.status).toBe("approved");

    // Edit src/ui/page.ts in working tree keeping the same baseline violation
    put(
      "src/ui/page.ts",
      "import { dbVal } from '../db/repo.ts';\nexport const p = dbVal + 1;\n",
    );
    const diffRes = (
      await evaluateBoundary(
        evaluator,
        config,
        { scope: "working_tree", snapshot: "diff" },
        repo,
        root,
      )
    ).payload as { status: string; new_violations_count: number };
    expect(diffRes.status).toBe("approved");
    expect(diffRes.new_violations_count).toBe(0);
    db.close();
  });

  it("retrieveUniversalContext honors query.continuation instead of repeating page 1", async () => {
    const { root, put } = makeRepo("septum-ucontext-");
    const bigBody = Array.from(
      { length: 20 },
      (_, i) =>
        `func helper${i}() int {\n\t// padding comment line for helper ${i}\n\treturn ${i} + 100\n}`,
    ).join("\n");
    const calls = Array.from({ length: 12 }, (_, i) => `helper${i}()`).join(
      " + ",
    );
    put(
      "pkg/main.go",
      `package pkg\n\nfunc Target() int {\n  return ${calls}\n}\n${bigBody}\n`,
    );

    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      app: {
        root: "pkg",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    const repo = new SeptumRepository(db.raw);
    repo.setMeta("parser_revision", PARSER_FINGERPRINT);
    await new IngestionPipeline(repo, root).run(config);

    const target = repo.findSymbolsByName("Target", {
      filePath: "pkg/main.go",
    })[0]!;
    const page1 = JSON.parse(
      (
        await retrieveUniversalContext(
          repo,
          config,
          { symbol: "Target", file_path: "pkg/main.go", budget_bytes: 1500 },
          target,
          root,
        )
      ).content[0]!.text,
    );
    expect(page1.continuation).toBeTruthy();

    // Passing invalid continuation is rejected
    const badPage = JSON.parse(
      (
        await retrieveUniversalContext(
          repo,
          config,
          {
            symbol: "Target",
            file_path: "pkg/main.go",
            budget_bytes: 1500,
            continuation: "invalid-token",
          },
          target,
          root,
        )
      ).content[0]!.text,
    );
    expect(badPage.status).toBe("invalid_continuation");

    // Passing valid continuation advances offset or source_offset
    const page2 = JSON.parse(
      (
        await retrieveUniversalContext(
          repo,
          config,
          {
            symbol: "Target",
            file_path: "pkg/main.go",
            budget_bytes: 1500,
            continuation: page1.continuation,
          },
          target,
          root,
        )
      ).content[0]!.text,
    );
    expect(
      page2.accounting.offset > page1.accounting.offset ||
        page2.accounting.source_offset > page1.accounting.source_offset,
    ).toBe(true);
    db.close();
  });
});
