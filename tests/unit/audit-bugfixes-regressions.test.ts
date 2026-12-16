import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { SerialWorkQueue } from "../../src/core/resources/work-queue.ts";
import {
  WatchBudget,
  WorkspaceWatcher,
} from "../../src/mcp/workspace-watcher.ts";

describe("audit bugfix regressions", () => {
  it("rebindFilesToDomain escapes SQLite LIKE wildcards (_ and %)", () => {
    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const makeDomain = (root: string) => ({
        root,
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      });
      const defaultDomainId = repo.upsertDomain("default", makeDomain("src"));
      const targetDomainId = repo.upsertDomain(
        "user_service",
        makeDomain("src/user_service"),
      );
      const percentDomainId = repo.upsertDomain(
        "percent_util",
        makeDomain("src/100%_util"),
      );

      repo.upsertFile(
        defaultDomainId,
        "src/user_service/index.ts",
        "unknown",
        "h1",
        10,
      );
      repo.upsertFile(
        defaultDomainId,
        "src/user-service/index.ts",
        "unknown",
        "h2",
        10,
      );
      repo.upsertFile(
        defaultDomainId,
        "src/userXservice/index.ts",
        "unknown",
        "h3",
        10,
      );
      repo.upsertFile(
        defaultDomainId,
        "src/100%_util/a.ts",
        "unknown",
        "h4",
        10,
      );
      repo.upsertFile(
        defaultDomainId,
        "src/10000_util/a.ts",
        "unknown",
        "h5",
        10,
      );

      const updatedUnderscore = repo.rebindFilesToDomain(
        "src/user_service",
        targetDomainId,
      );
      expect(updatedUnderscore).toBe(1);
      expect(repo.getFileByPath("src/user_service/index.ts")?.domain_id).toBe(
        targetDomainId,
      );
      expect(repo.getFileByPath("src/user-service/index.ts")?.domain_id).toBe(
        defaultDomainId,
      );
      expect(repo.getFileByPath("src/userXservice/index.ts")?.domain_id).toBe(
        defaultDomainId,
      );

      const updatedPercent = repo.rebindFilesToDomain(
        "src/100%_util",
        percentDomainId,
      );
      expect(updatedPercent).toBe(1);
      expect(repo.getFileByPath("src/100%_util/a.ts")?.domain_id).toBe(
        percentDomainId,
      );
      expect(repo.getFileByPath("src/10000_util/a.ts")?.domain_id).toBe(
        defaultDomainId,
      );
    } finally {
      db.close();
    }
  });

  it("WorkspaceWatcher stays in native mode when encountering inaccessible or vanished directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-watch-enoent-"));
    const lockedDir = join(root, "src", "locked");
    mkdirSync(lockedDir, { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"watch-enoent"}');
    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);
    const pipeline = new IngestionPipeline(repo, root);
    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      src: {
        root: "src",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const budget = new WatchBudget(2048);
    const ready = pipeline.run(config).then(() => {});
    const queue = new SerialWorkQueue();

    // Make subdirectory unreadable (EACCES on non-root) and verify registerDirectories does not degrade to polling.
    const isRoot =
      typeof process.getuid === "function" && process.getuid() === 0;
    if (!isRoot) {
      chmodSync(lockedDir, 0o000);
    }
    const watcher = new WorkspaceWatcher(
      root,
      repo,
      pipeline,
      ready,
      queue,
      budget,
      () => config,
    );
    try {
      expect(watcher.mode).toBe("native");
      // Remove the root's child dir and trigger a re-registration via flush(true)
      if (!isRoot) {
        chmodSync(lockedDir, 0o755);
      }
      rmSync(lockedDir, { recursive: true, force: true });
      await watcher.flush(true);
      expect(watcher.mode).toBe("native");
    } finally {
      if (!isRoot) {
        try {
          chmodSync(lockedDir, 0o755);
        } catch {
          /* already removed */
        }
      }
      await watcher.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("WorkspaceWatcher.flush isolates per-caller AbortSignal from shared in-flight flush", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-watch-abort-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"watch-abort"}');
    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);
    const pipeline = new IngestionPipeline(repo, root);
    const config = ConfigLoader.getDefaultConfig();
    config.domains = {
      src: {
        root: "src",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        archetypes: {},
      },
    };
    const budget = new WatchBudget(2048);
    const ready = Promise.resolve();
    const queue = new SerialWorkQueue();

    let releaseRun!: () => void;
    let runStarted!: () => void;
    const runStartedPromise = new Promise<void>((res) => {
      runStarted = res;
    });
    const gate = new Promise<void>((res) => {
      releaseRun = res;
    });
    const origRun = pipeline.run.bind(pipeline);
    let callCount = 0;
    pipeline.run = async (...args) => {
      callCount++;
      if (callCount === 1) {
        runStarted();
        await gate;
      }
      return origRun(...args);
    };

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
    try {
      const controllerA = new AbortController();
      const controllerB = new AbortController();

      const flushA = watcher.flush(true, controllerA.signal);
      await runStartedPromise;
      const flushB = watcher.flush(true, controllerB.signal);

      // Yield once so flushB reaches the shared `this.flushing` await
      await new Promise((res) => setImmediate(res));

      const abortReason = new Error("caller A cancelled");
      controllerA.abort(abortReason);

      await expect(flushA).rejects.toBe(abortReason);

      // Now let the underlying shared flush complete; caller B must resolve cleanly
      releaseRun();
      await expect(flushB).resolves.toBeUndefined();
    } finally {
      releaseRun();
      await watcher.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
