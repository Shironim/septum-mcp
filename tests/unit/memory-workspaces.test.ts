import { RESOURCE_LIMITS } from "../../src/core/resources/limits.ts";
import { waitForSharedWork } from "../../src/core/resources/work-queue.ts";
import { describe, expect, it } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import {
  WorkspaceManager,
  resolveServerWorkspace,
} from "../../src/mcp/workspace-manager.ts";
import { resolveOptionalInitialWorkspace } from "../../src/mcp/server.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { createSeptumEngine } from "../../src/engine.ts";

function fixture(count = RESOURCE_LIMITS.workspaces + 2) {
  const parent = mkdtempSync(join(tmpdir(), "septum-context-"));
  const roots = Array.from({ length: count }, (_, i) => {
    const root = join(parent, String(i));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"name":"fixture"}');
    writeFileSync(join(root, "src/a.ts"), "export function a() {}");
    return root;
  });
  return { parent, roots };
}
describe("workspace admission and leases", () => {
  it("bounds live contexts, protects busy leases, and reopens evicted workspaces", async () => {
    const limit = RESOURCE_LIMITS.workspaces,
      f = fixture(limit + 2),
      manager = new WorkspaceManager();
    try {
      const leases = f.roots
        .slice(0, limit)
        .map((root) => manager.acquire(root));
      await Promise.all(leases.map((l) => l.context.ready));
      expect(() => manager.acquire(f.roots[limit])).toThrow("busy");
      leases[0].release();
      const extra = manager.acquire(f.roots[limit]);
      await extra.context.ready;
      expect(manager.size).toBe(limit);
      extra.release();
      for (const lease of leases) lease.release();
      const reopened = manager.acquire(f.roots[0]);
      await reopened.context.ready;
      expect(reopened.context.repo.getFileByPath("src/a.ts")).not.toBeNull();
      reopened.release();
    } finally {
      await manager.close();
      rmSync(f.parent, { recursive: true, force: true });
    }
    expect(manager.size).toBe(0);
    expect(manager.watchCount).toBe(0);
  });
  it("expires idle contexts and preserves SQLite data", async () => {
    const f = fixture();
    let now = 0;
    const manager = new WorkspaceManager(() => now);
    try {
      const lease = manager.acquire(f.roots[0]);
      await lease.context.ready;
      lease.release();
      now = 600001;
      await manager.expireIdle();
      expect(manager.size).toBe(0);
      const again = manager.acquire(f.roots[0]);
      await again.context.ready;
      expect(again.context.repo.getFileByPath("src/a.ts")).not.toBeNull();
      again.release();
    } finally {
      await manager.close();
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
  it("keeps explicit unmarked directories exact, canonicalizes aliases and rejects broad roots", () => {
    const f = fixture();
    try {
      const plain = join(f.parent, "plain");
      mkdirSync(plain);
      const alias = join(f.parent, "alias");
      symlinkSync(plain, alias);
      expect(resolveServerWorkspace({ workspacePath: plain })).toBe(plain);
      expect(resolveServerWorkspace({ workspacePath: alias })).toBe(plain);
      expect(() =>
        resolveServerWorkspace({ workspacePath: homedir() }),
      ).toThrow();
      expect(() => resolveServerWorkspace({ workspacePath: "/" })).toThrow();
      expect(() =>
        resolveServerWorkspace({ initial: true, cwd: plain }),
      ).toThrow("SEPTUM_WORKSPACE_ROOT");
      expect(resolveOptionalInitialWorkspace({ cwd: plain })).toBeUndefined();
      expect(
        resolveOptionalInitialWorkspace({ cwd: homedir() }),
      ).toBeUndefined();
      expect(resolveOptionalInitialWorkspace({ cwd: f.roots[0] })).toBe(
        f.roots[0],
      );
    } finally {
      rmSync(f.parent, { recursive: true, force: true });
    }
  });
});

it("a cancelled request detaches while another request can finish waiting for the same workspace work", async () => {
  const controller = new AbortController();
  const shared = Promise.withResolvers<string>();
  const first = waitForSharedWork(shared.promise, controller.signal);
  const second = waitForSharedWork(
    shared.promise,
    new AbortController().signal,
  );
  controller.abort(new Error("client cancelled"));
  await expect(first).rejects.toThrow("client cancelled");
  shared.resolve("index ready");
  await expect(second).resolves.toBe("index ready");
});

it("limits requests waiting for workspace readiness and recovers admission after cancellation", async () => {
  const f = fixture();
  const manager = new WorkspaceManager();
  const lease = manager.acquire(f.roots[0]!);
  const readiness = Promise.withResolvers<void>();
  const waitingContext = { ...lease.context, ready: readiness.promise };
  const cancellation = new AbortController();
  const waiting = Array.from({ length: RESOURCE_LIMITS.maxQueuePending }, () =>
    manager.runInWorkspace(waitingContext, async () => {}, {
      signal: cancellation.signal,
    }),
  );
  const settled = Promise.allSettled(waiting);
  try {
    await expect(
      manager.runInWorkspace(waitingContext, async () => {}),
    ).rejects.toThrow("workspace request limit");
    cancellation.abort();
    expect(
      (await settled).every((result) => result.status === "rejected"),
    ).toBe(true);
    await expect(
      manager.runInWorkspace(lease.context, async () => "admitted"),
    ).resolves.toBe("admitted");
  } finally {
    cancellation.abort();
    await settled;
    readiness.resolve();
    lease.release();
    await manager.close();
    rmSync(f.parent, { recursive: true, force: true });
  }
});

it("passes a frozen per-request config snapshot in runInWorkspace without mutating shared context config", async () => {
  const f = fixture(1);
  const manager = new WorkspaceManager();
  try {
    const lease = manager.acquire(f.roots[0], { watch: false });
    await lease.context.ready;
    const initialConfig = lease.context.config;
    const seen = await Promise.all([
      manager.runInWorkspace(
        lease.context,
        async (ctx) => ({
          frozen: Object.isFrozen(ctx.config),
          sameRef: ctx.config === initialConfig,
          dbPath: ctx.config.settings.db_path,
        }),
        { mode: "read" },
      ),
      manager.runInWorkspace(
        lease.context,
        async (ctx) => ({
          frozen: Object.isFrozen(ctx.config),
          sameRef: ctx.config === initialConfig,
          dbPath: ctx.config.settings.db_path,
        }),
        { mode: "read" },
      ),
    ]);
    expect(seen).toEqual([
      { frozen: true, sameRef: false, dbPath: initialConfig.settings.db_path },
      { frozen: true, sameRef: false, dbPath: initialConfig.settings.db_path },
    ]);
    expect(lease.context.config).toBe(initialConfig);
    lease.release();
  } finally {
    await manager.close();
    rmSync(f.parent, { recursive: true, force: true });
  }
});

it("reopens SQLite handle and invalidates stale contexts when .septum/septum.db is replaced on disk", async () => {
  const f = fixture(1);
  const root = f.roots[0]!;
  mkdirSync(join(root, "src/orders"), { recursive: true });
  mkdirSync(join(root, "src/billing"), { recursive: true });
  writeFileSync(
    join(root, "src/orders/order.ts"),
    'import { inv } from "../billing/invoice"; export const o = inv;',
  );
  writeFileSync(join(root, "src/billing/invoice.ts"), "export const inv = 1;");

  const manager = new WorkspaceManager();
  try {
    const firstLease = manager.acquire(root, { watch: false });
    await firstLease.context.ready;
    firstLease.context.repo.upsertDomain(
      "orders",
      { root: "src/orders", forbidden_dependencies: ["billing"] },
      root,
    );
    firstLease.context.repo.upsertDomain(
      "billing",
      { root: "src/billing" },
      root,
    );
    const oldContext = firstLease.context;
    firstLease.release();

    // Simulate external CLI `rm -f .septum/septum.db* && septum init` replacing the DB inode
    const dbBase = join(root, ".septum", "septum.db");
    rmSync(dbBase, { force: true });
    rmSync(`${dbBase}-wal`, { force: true });
    rmSync(`${dbBase}-shm`, { force: true });

    const cliDb = new SeptumDatabase(dbBase);
    try {
      const cliRepo = new SeptumRepository(cliDb.raw);
      cliRepo.upsertDomain("core", { root: "src" }, root);
    } finally {
      cliDb.close();
    }

    // Calling runInWorkspace with the old context must transparently reopen the new DB inode
    const domainsFromOldCtx = await manager.runInWorkspace(
      oldContext,
      async (ctx) => Object.keys(ctx.config.domains),
      { mode: "read" },
    );
    expect(domainsFromOldCtx).toEqual(["core"]);

    // Subsequent acquire must also return the new DB state
    const secondLease = manager.acquire(root, { watch: false });
    try {
      await secondLease.context.ready;
      const domains = secondLease.context.repo
        .getAllDomains()
        .map((d) => d.name);
      expect(domains).toEqual(["core"]);
    } finally {
      secondLease.release();
    }
  } finally {
    await manager.close();
    rmSync(f.parent, { recursive: true, force: true });
  }
});

it("createSeptumEngine picks up externally recreated .septum/septum.db without restart", async () => {
  const f = fixture(1);
  const root = f.roots[0]!;
  mkdirSync(join(root, "src/orders"), { recursive: true });
  mkdirSync(join(root, "src/billing"), { recursive: true });
  writeFileSync(
    join(root, "src/orders/order.ts"),
    'import { inv } from "../billing/invoice"; export const o = inv;',
  );
  writeFileSync(join(root, "src/billing/invoice.ts"), "export const inv = 1;");

  const dbBase = join(root, ".septum", "septum.db");
  const initDb = new SeptumDatabase(dbBase);
  try {
    const repo = new SeptumRepository(initDb.raw);
    repo.upsertDomain(
      "orders",
      { root: "src/orders", forbidden_dependencies: ["billing"] },
      root,
    );
    repo.upsertDomain("billing", { root: "src/billing" }, root);
  } finally {
    initDb.close();
  }

  const engine = createSeptumEngine({ workspacePath: root, watch: false });
  try {
    await engine.sync({ verifyContent: true });
    const before = await engine.checkBoundary();
    expect(before.status).toBe("rejected");

    // Externally delete and re-init DB with a single unified domain
    rmSync(dbBase, { force: true });
    rmSync(`${dbBase}-wal`, { force: true });
    rmSync(`${dbBase}-shm`, { force: true });

    const newDb = new SeptumDatabase(dbBase);
    try {
      const repo = new SeptumRepository(newDb.raw);
      repo.upsertDomain("core", { root: "src" }, root);
    } finally {
      newDb.close();
    }

    const catalog = await engine.map({ action: "catalog" });
    expect(
      (catalog.domains as Array<{ name: string }>).map((d) => d.name),
    ).toEqual(["core"]);

    const after = await engine.checkBoundary();
    expect(after.status).toBe("approved");
  } finally {
    await engine.close();
    rmSync(f.parent, { recursive: true, force: true });
  }
});
