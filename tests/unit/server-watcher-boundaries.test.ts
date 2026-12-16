import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { evaluateBoundary } from "../../src/core/boundary/audit.ts";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { auditWorkingTreeFiles } from "../../src/core/boundary/staged-auditor.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import {
  ReadWriteWorkQueue,
  SerialWorkQueue,
} from "../../src/core/resources/work-queue.ts";
import { createSeptumEngine } from "../../src/engine.ts";
import { createMcpServer } from "../../src/mcp/server.ts";
import { WorkspaceManager } from "../../src/mcp/workspace-manager.ts";
import {
  WatchBudget,
  WorkspaceWatcher,
} from "../../src/mcp/workspace-watcher.ts";

const cleanupDirs: string[] = [];

function makeWorkspace(
  prefix: string,
  withGit = false,
): {
  root: string;
  put: (rel: string, content: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(root);
  if (withGit) {
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: root,
      stdio: "ignore",
    });
  }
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

describe("septum P1 server, watcher, and working-tree boundary regressions", () => {
  it("queues septum_slice via createMcpServer on the write lane even when slices_dirty is unset", async () => {
    const { root, put } = makeWorkspace("septum-p1-mcp-slice-");
    put("package.json", '{"name":"slice-write-lane"}\n');
    put(
      "src/app/routes.ts",
      `export function registerRoutes(app: { get: (p: string, h: () => string) => void }) {\n  app.get("/health", () => "ok");\n}\n`,
    );

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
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
    db.close();

    const manager = new WorkspaceManager();
    manager.initialRoot = root;
    const server = createMcpServer(manager, { initialRoot: root });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p1-test-client", version: "1.0.0" });

    const runInWorkspaceSpy = spyOn(manager, "runInWorkspace");
    const runWriteSpy = spyOn(ReadWriteWorkQueue.prototype, "runWrite");
    const runReadSpy = spyOn(ReadWriteWorkQueue.prototype, "runRead");

    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const lease = manager.acquire(root, { watch: false });
      try {
        await lease.context.ready;
        // Simulate stale semantic inputs while slices_dirty is unset ("")
        expect(lease.context.repo.getMeta("slices_dirty")).not.toBe("1");
        lease.context.repo.setMeta(
          "semantic_extractor_revision",
          "stale-revision",
        );
      } finally {
        lease.release();
      }

      runInWorkspaceSpy.mockClear();
      runWriteSpy.mockClear();
      runReadSpy.mockClear();

      const result = await client.callTool({
        name: "septum_slice",
        arguments: { query: "/health", workspace_path: root, format: "json" },
      });
      expect(result.isError).not.toBe(true);

      const sliceCalls = runInWorkspaceSpy.mock.calls;
      expect(sliceCalls.length).toBe(1);
      expect(sliceCalls[0]?.[2]?.mode).toBe("write");
      expect(runWriteSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(runReadSpy).not.toHaveBeenCalled();

      // Verify rebuildSliceCatalog actually refreshed SQLite under the write lane
      const verifyLease = manager.acquire(root, { watch: false });
      try {
        expect(
          verifyLease.context.repo.getMeta("semantic_extractor_revision"),
        ).not.toBe("stale-revision");
        expect(verifyLease.context.repo.getMeta("slices_dirty")).toBe("");
      } finally {
        verifyLease.release();
      }
    } finally {
      runInWorkspaceSpy.mockRestore();
      runWriteSpy.mockRestore();
      runReadSpy.mockRestore();
      await client.close();
      await server.close();
      await manager.close();
    }
  });

  it("queues engine.slice() on the write lane even when slices_dirty is unset", async () => {
    const { root, put } = makeWorkspace("septum-p1-engine-slice-");
    put("package.json", '{"name":"engine-slice-write-lane"}\n');
    put("src/app/index.ts", "export function ping() { return 'pong'; }\n");

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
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
    db.close();

    const engine = createSeptumEngine({ workspacePath: root, watch: false });
    const runInWorkspaceSpy = spyOn(
      WorkspaceManager.prototype,
      "runInWorkspace",
    );
    const runWriteSpy = spyOn(ReadWriteWorkQueue.prototype, "runWrite");
    const runReadSpy = spyOn(ReadWriteWorkQueue.prototype, "runRead");

    try {
      await engine.sync();

      // Force sliceInputsCurrent() -> false while slices_dirty remains ""
      const inspectDb = new SeptumDatabase(join(root, ".septum/septum.db"));
      const inspectRepo = new SeptumRepository(inspectDb.raw);
      expect(inspectRepo.getMeta("slices_dirty")).not.toBe("1");
      inspectRepo.setMeta("semantic_extractor_revision", "stale-revision");
      inspectDb.close();

      runInWorkspaceSpy.mockClear();
      runWriteSpy.mockClear();
      runReadSpy.mockClear();

      const res = await engine.slice({ query: "ping" });
      expect(res.query).toBe("ping");

      expect(runInWorkspaceSpy).toHaveBeenCalledTimes(1);
      expect(runInWorkspaceSpy.mock.calls[0]?.[2]?.mode).toBe("write");
      expect(runWriteSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(runReadSpy).not.toHaveBeenCalled();
    } finally {
      runInWorkspaceSpy.mockRestore();
      runWriteSpy.mockRestore();
      runReadSpy.mockRestore();
      await engine.close();
    }
  });

  it("refreshes resolved_target_file on watcher flush when ingestFile or removeFile sets slices_dirty", async () => {
    const { root, put } = makeWorkspace("septum-p1-watcher-targets-");
    put("package.json", '{"name":"watcher-targets-fixture"}\n');
    put("src/a/a.ts", "import { b } from '../b/b.ts';\nexport const a = b;\n");
    mkdirSync(join(root, "src/b"), { recursive: true });

    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);
    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      a: {
        root: "src/a",
        allowed_dependencies: ["b"],
        forbidden_dependencies: [],
        archetypes: {},
      },
      b: {
        root: "src/b",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const pipeline = new IngestionPipeline(repo, root);
    const queue = new SerialWorkQueue();
    const budget = new WatchBudget(256);
    const ready = pipeline.run(config).then(() => {});
    const watcher = new WorkspaceWatcher(
      root,
      repo,
      pipeline,
      ready,
      queue,
      budget,
      () => config,
      false,
    );
    // Keep watcher in native-style incremental mode so flush(false) exercises pending sourceEvents directly
    watcher.mode = "native";

    try {
      await ready;
      // Prime lastVerify so flush(false) does not trigger full verifyContent run
      await watcher.flush(true);

      const beforeRows = repo.getDependencyResolutionRows();
      expect(beforeRows.length).toBe(1);
      expect(beforeRows[0]!.source_file).toBe("src/a/a.ts");
      expect(beforeRows[0]!.resolved_target_file).toBeNull();

      // Create src/b/b.ts and notify watcher; ingestFile sets slices_dirty = "1"
      put("src/b/b.ts", "export const b = 42;\n");
      watcher.notify("src/b/b.ts");
      await watcher.flush(false);

      const afterAddRows = repo.getDependencyResolutionRows();
      expect(afterAddRows.length).toBe(1);
      expect(afterAddRows[0]!.resolved_target_file).toBe("src/b/b.ts");
      expect(repo.getMeta("slices_dirty")).toBe("");
      expect(repo.getMeta("resolved_targets_dirty")).toBe("");

      // Delete src/b/b.ts and notify watcher; removeFile sets slices_dirty = "1"
      rmSync(join(root, "src/b/b.ts"));
      watcher.notify("src/b/b.ts");
      await watcher.flush(false);

      const afterDeleteRows = repo.getDependencyResolutionRows();
      expect(afterDeleteRows.length).toBe(1);
      expect(afterDeleteRows[0]!.resolved_target_file).toBeNull();
      expect(repo.getMeta("slices_dirty")).toBe("");
      expect(repo.getMeta("resolved_targets_dirty")).toBe("");
    } finally {
      await watcher.close();
      db.close();
    }
  });

  it("refreshes resolved_target_file in pipeline.run when resolved_targets_dirty was marked by direct ingestFile", async () => {
    const { root, put } = makeWorkspace("septum-p1-pipeline-targets-", true);
    put("package.json", '{"name":"pipeline-targets-fixture"}\n');
    put("src/a/a.ts", "import { b } from '../b/b.ts';\nexport const a = b;\n");
    mkdirSync(join(root, "src/b"), { recursive: true });
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: root,
      stdio: "ignore",
    });

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    const repo = new SeptumRepository(db.raw);
    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      a: {
        root: "src/a",
        allowed_dependencies: ["b"],
        forbidden_dependencies: [],
        archetypes: {},
      },
      b: {
        root: "src/b",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const pipeline = new IngestionPipeline(repo, root);
    try {
      await pipeline.run(config);
      expect(
        repo.getDependencyResolutionRows()[0]!.resolved_target_file,
      ).toBeNull();

      put("src/b/b.ts", "export const b = 7;\n");
      const changed = await pipeline.ingestFile(
        join(root, "src/b/b.ts"),
        config,
      );
      expect(changed).toBe(true);
      expect(repo.getMeta("resolved_targets_dirty")).toBe("1");

      // Subsequent pipeline.run (delta or full) must still refresh a.ts's resolved_target_file
      await pipeline.run(config);
      expect(repo.getDependencyResolutionRows()[0]!.resolved_target_file).toBe(
        "src/b/b.ts",
      );
      expect(repo.getMeta("resolved_targets_dirty")).toBe("");
    } finally {
      db.close();
    }
  });

  it("auditWorkingTreeFiles excludes staged git-rm deleted files so stale SQLite edges do not trigger phantom cycles", async () => {
    const { root, put } = makeWorkspace("septum-p1-wt-gitrm-", true);
    put("package.json", '{"name":"wt-gitrm-fixture"}\n');
    put("src/a/a.ts", "import { b } from '../b/b.ts';\nexport const a = b;\n");
    put("src/b/b.ts", "import { a } from '../a/a.ts';\nexport const b = a;\n");
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "c0-cycle"], {
      cwd: root,
      stdio: "ignore",
    });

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
        allowed_dependencies: ["a"],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    const repo = new SeptumRepository(db.raw);
    try {
      await new IngestionPipeline(repo, root).run(config);

      // Break the cycle by deleting b.ts with `git rm` and removing the import from a.ts
      execFileSync("git", ["rm", "-f", "src/b/b.ts"], {
        cwd: root,
        stdio: "ignore",
      });
      put("src/a/a.ts", "export const a = 1;\n");

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const res = await auditWorkingTreeFiles(evaluator, config, root, repo);
      expect(res.files).toEqual(["src/a/a.ts", "src/b/b.ts"]);
      expect(
        res.violations.filter((v) => v.rule === "circular_dependency"),
      ).toEqual([]);
      expect(res.violations).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("auditWorkingTreeFiles excludes unstaged deleted files from existingDeps to prevent phantom cycles", async () => {
    const { root, put } = makeWorkspace("septum-p1-wt-rm-", true);
    put("package.json", '{"name":"wt-rm-fixture"}\n');
    put("src/a/a.ts", "import { b } from '../b/b.ts';\nexport const a = b;\n");
    put("src/b/b.ts", "import { c } from '../c/c.ts';\nexport const b = c;\n");
    put("src/c/c.ts", "import { a } from '../a/a.ts';\nexport const c = a;\n");
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "c0-3cycle"], {
      cwd: root,
      stdio: "ignore",
    });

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
    try {
      await new IngestionPipeline(repo, root).run(config);

      // Unstaged deletion of b.ts while modifying c.ts (a.ts untouched)
      rmSync(join(root, "src/b/b.ts"));
      put(
        "src/c/c.ts",
        "import { a } from '../a/a.ts';\nexport const c = a + 1;\n",
      );

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const res = await auditWorkingTreeFiles(evaluator, config, root, repo);
      expect(res.files).toEqual(["src/b/b.ts", "src/c/c.ts"]);
      expect(
        res.violations.filter((v) => v.rule === "circular_dependency"),
      ).toEqual([]);
      expect(res.violations).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("auditWorkingTreeFiles handles deletion-only working tree changes cleanly", async () => {
    const { root, put } = makeWorkspace("septum-p1-wt-only-del-", true);
    put("package.json", '{"name":"wt-only-del-fixture"}\n');
    put("src/a/a.ts", "export const a = 1;\n");
    put("src/b/b.ts", "import { a } from '../a/a.ts';\nexport const b = a;\n");
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: root,
      stdio: "ignore",
    });

    const config = ConfigLoader.getDefaultConfig();
    config.settings.enforcement = "strict";
    config.domains = {
      a: {
        root: "src/a",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
      b: {
        root: "src/b",
        allowed_dependencies: ["a"],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    const repo = new SeptumRepository(db.raw);
    try {
      await new IngestionPipeline(repo, root).run(config);

      rmSync(join(root, "src/b/b.ts"));

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const rawRes = await auditWorkingTreeFiles(evaluator, config, root, repo);
      expect(rawRes).toEqual({
        files: ["src/b/b.ts"],
        violations: [],
        warnings: [],
        resolution_issues: [],
      });

      const boundaryRes = (
        await evaluateBoundary(
          evaluator,
          config,
          { scope: "working_tree" },
          repo,
          root,
        )
      ).payload as {
        status: string;
        total_checked: number;
        changed_files: string[];
        total_violations: number;
      };
      expect(boundaryRes.status).toBe("approved");
      expect(boundaryRes.total_checked).toBe(1);
      expect(boundaryRes.changed_files).toEqual(["src/b/b.ts"]);
      expect(boundaryRes.total_violations).toBe(0);
    } finally {
      db.close();
    }
  });
});
