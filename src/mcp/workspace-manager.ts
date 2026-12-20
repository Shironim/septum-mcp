import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigLoader, resolveDatabasePath } from "../core/config/loader.ts";
import type { ValidatedSeptumConfig } from "../core/config/schema.ts";
import { SeptumDatabase } from "../core/database/client.ts";
import { SeptumRepository } from "../core/database/repository.ts";
import { BoundaryEvaluator } from "../core/boundary/evaluator.ts";
import { ModuleResolver } from "../core/resolver/module-resolver.ts";
import {
  findProjectRoot,
  isAppHostDirectory,
  isPathContained,
  PROJECT_ROOT_MARKERS,
} from "../core/resolver/path-resolver.ts";
import { IngestionPipeline } from "../core/ingestion/pipeline.ts";
import { RESOURCE_LIMITS } from "../core/resources/limits.ts";
import {
  ReadWriteWorkQueue,
  waitForSharedWork,
} from "../core/resources/work-queue.ts";
import { WatchBudget, WorkspaceWatcher } from "./workspace-watcher.ts";
import { DomainRootConflictError } from "../core/config/domain-ownership.ts";
import { WorkspaceBusyError } from "../core/errors.ts";
import { SeptumTelemetry } from "../core/telemetry/telemetry.ts";

function readDbIdentity(dbPath: string): { dev: number; ino: number } | null {
  if (dbPath === ":memory:") return null;
  try {
    const stat = statSync(dbPath);
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

function isSafeWorkspaceRoot(root: string): boolean {
  try {
    return (
      statSync(root).isDirectory() &&
      root !== dirname(root) &&
      root !== realpathSync(homedir()) &&
      !isAppHostDirectory(root)
    );
  } catch {
    return false;
  }
}

export function findInitializedAncestor(
  startDir: string,
  boundaryRoot?: string,
): string | undefined {
  let current: string;
  try {
    current = realpathSync(startDir);
  } catch {
    return undefined;
  }
  const canonicalBoundary = boundaryRoot
    ? (() => {
        try {
          return realpathSync(boundaryRoot);
        } catch {
          return boundaryRoot;
        }
      })()
    : undefined;
  while (isSafeWorkspaceRoot(current)) {
    if (canonicalBoundary && !isPathContained(current, canonicalBoundary))
      break;
    if (isWorkspaceInitialized(current)) return current;
    // Stop walking above a git repository root so we never escape into an unrelated parent workspace.
    if (existsSync(join(current, ".git"))) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function normalizeClientRoots(
  roots: ReadonlyArray<{ uri?: string }>,
): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of roots) {
    if (!entry?.uri || typeof entry.uri !== "string") continue;
    let rawPath: string;
    try {
      if (entry.uri.startsWith("file://")) {
        rawPath = fileURLToPath(entry.uri);
      } else if (isAbsolute(entry.uri)) {
        rawPath = entry.uri;
      } else {
        continue;
      }
      const canonical = realpathSync(rawPath);
      if (!isSafeWorkspaceRoot(canonical) || seen.has(canonical)) continue;
      seen.add(canonical);
      normalized.push(canonical);
    } catch {
      // Ignore invalid or inaccessible client root URIs.
    }
  }
  return normalized;
}

export function resolveServerWorkspace(
  options: {
    workspacePath?: string;
    filePath?: string;
    fallbackRoot?: string;
    knownRoots?: string[];
    clientRoots?: string[];
    boundaryRoot?: string;
    initial?: boolean;
    cwd?: string;
  } = {},
): string {
  const cwd = options.cwd || process.cwd();
  const envExplicit = !options.filePath
    ? process.env.SEPTUM_WORKSPACE_ROOT || process.env.WORKSPACE_ROOT
    : undefined;
  const clientRoots = options.clientRoots ?? [];
  let root: string;
  if (options.workspacePath) {
    const candidate = resolve(cwd, options.workspacePath);
    if (isWorkspaceInitialized(candidate)) {
      root = candidate;
    } else {
      const containingKnown = options.knownRoots?.find(
        (known) =>
          isPathContained(candidate, known) &&
          isWorkspaceInitialized(known) &&
          (!options.boundaryRoot ||
            isPathContained(known, options.boundaryRoot)),
      );
      root =
        containingKnown ??
        findInitializedAncestor(candidate, options.boundaryRoot) ??
        candidate;
    }
  } else if (
    options.filePath &&
    (isAbsolute(options.filePath) || /[\\/]/.test(options.filePath))
  ) {
    const absTarget = resolve(options.fallbackRoot || cwd, options.filePath);
    // SV-04: Prefer known/registered workspace roots that already contain this file before falling back to nested markers
    const containingKnown = options.knownRoots?.find((known) =>
      isPathContained(absTarget, known),
    );
    if (containingKnown && isWorkspaceInitialized(containingKnown)) {
      root = containingKnown;
    } else {
      root = findProjectRoot(absTarget);
    }
  } else if (clientRoots.length === 1) {
    root = clientRoots[0]!;
  } else if (clientRoots.length > 1) {
    const normalizedEnv = envExplicit
      ? (() => {
          try {
            return realpathSync(resolve(cwd, envExplicit));
          } catch {
            return resolve(cwd, envExplicit);
          }
        })()
      : undefined;
    if (normalizedEnv && clientRoots.includes(normalizedEnv)) {
      root = normalizedEnv;
    } else {
      const initializedClientRoots = clientRoots.filter(
        (r) =>
          existsSync(r) && isSafeWorkspaceRoot(r) && isWorkspaceInitialized(r),
      );
      if (initializedClientRoots.length === 1) {
        root = initializedClientRoots[0]!;
      } else {
        throw new Error(
          `Ambiguous workspace: multiple client roots are active (${clientRoots.join(", ")}). Pass workspace_path or file_path to target a specific workspace.`,
        );
      }
    }
  } else if (envExplicit) {
    root = resolve(cwd, envExplicit);
  } else if (options.fallbackRoot && existsSync(options.fallbackRoot)) {
    const resolvedFallback = (() => {
      try {
        return realpathSync(options.fallbackRoot!);
      } catch {
        return resolve(cwd, options.fallbackRoot!);
      }
    })();
    if (existsSync(resolvedFallback) && isSafeWorkspaceRoot(resolvedFallback)) {
      root = options.fallbackRoot;
    } else {
      const safeKnown = (options.knownRoots ?? []).filter(
        (r) =>
          existsSync(r) && isSafeWorkspaceRoot(r) && isWorkspaceInitialized(r),
      );
      if (safeKnown.length === 1) {
        root = safeKnown[0]!;
      } else if (
        existsSync(cwd) &&
        isSafeWorkspaceRoot(cwd) &&
        PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(cwd, marker)))
      ) {
        root = cwd;
      } else if (
        existsSync(cwd) &&
        isSafeWorkspaceRoot(cwd) &&
        !PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(cwd, marker)))
      ) {
        throw new Error(
          "No project marker in CWD. Set SEPTUM_WORKSPACE_ROOT to an explicit workspace directory.",
        );
      } else {
        root = options.fallbackRoot;
      }
    }
  } else {
    if (!PROJECT_ROOT_MARKERS.some((marker) => existsSync(join(cwd, marker))))
      throw new Error(
        "No project marker in CWD. Set SEPTUM_WORKSPACE_ROOT to an explicit workspace directory.",
      );
    root = cwd;
  }
  root = realpathSync(root);
  if (!isSafeWorkspaceRoot(root)) {
    const safeKnown = (options.knownRoots ?? []).filter(
      (r) =>
        existsSync(r) && isSafeWorkspaceRoot(r) && isWorkspaceInitialized(r),
    );
    const hint =
      safeKnown.length > 0
        ? ` Active initialized workspaces: ${safeKnown.join(", ")}.`
        : "";
    throw new Error(
      `Unsafe Septum serve workspace: ${root}. Pass workspace_path explicitly or configure MCP client roots.${hint}`,
    );
  }

  // SV-04: Validate file-workspace consistency when both are present
  if (
    options.workspacePath &&
    options.filePath &&
    isAbsolute(options.filePath)
  ) {
    if (!isPathContained(options.filePath, root)) {
      throw new Error(
        `File '${options.filePath}' does not belong to workspace '${root}'.`,
      );
    }
  }

  return root;
}

export function isWorkspaceInitialized(root: string): boolean {
  try {
    // SV-03: Pure .septum directory without db is uninitialized
    return existsSync(join(root, ".septum", "septum.db"));
  } catch {
    return false;
  }
}

export interface WorkspaceContext {
  root: string;
  config: ValidatedSeptumConfig;
  db: SeptumDatabase;
  repo: SeptumRepository;
  evaluator: BoundaryEvaluator;
  pipeline: IngestionPipeline;
  ready: Promise<void>;
  watcher: WorkspaceWatcher;
  queue: ReadWriteWorkQueue;
}
interface Entry {
  context: WorkspaceContext;
  leases: number;
  lastUsed: number;
  initializing: boolean;
  abort: AbortController;
  disposal?: Promise<void>;
  dbPath: string;
  dbIdentity: { dev: number; ino: number } | null;
  acquireOptions?: { deferDiscovery?: boolean; watch?: boolean };
}
export interface WorkspaceLease {
  context: WorkspaceContext;
  release(): void;
}

export class WorkspaceManager {
  private contexts = new Map<string, Entry>();
  private staleDisposedContexts = new WeakSet<WorkspaceContext>();
  private budget = new WatchBudget();
  private disposals = new Set<Promise<void>>();
  private closed = false;
  private activeRequests = 0;
  private closing: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setInterval>;
  initialRoot?: string;
  lastRoot?: string;
  private _clientRoots: string[] = [];
  get activeRoots(): string[] {
    return [...this.contexts.keys()];
  }
  get clientRoots(): string[] {
    return [...this._clientRoots];
  }
  get primaryClientRoot(): string | undefined {
    if (this._clientRoots.length === 0) return undefined;
    return (
      this._clientRoots.find(isWorkspaceInitialized) ?? this._clientRoots[0]
    );
  }
  setClientRoots(roots: ReadonlyArray<{ uri?: string }>): string[] {
    this._clientRoots = normalizeClientRoots(roots);
    return [...this._clientRoots];
  }
  constructor(private readonly now: () => number = Date.now) {
    this.idleTimer = setInterval(() => {
      void this.expireIdle().catch((error) =>
        SeptumTelemetry.recordSystemEvent({
          level: "WARN",
          component: "workspace_manager",
          event: "idle_expiration_failed",
          fields: { message: String(error).slice(0, 256) },
          workspaceRoot:
            this.lastRoot ?? this.primaryClientRoot ?? this.initialRoot ?? null,
        }),
      );
    }, 60_000);
    this.idleTimer.unref();
  }
  get size(): number {
    return this.contexts.size;
  }
  get watchCount(): number {
    return this.budget.count;
  }
  get syncDurationMs(): number {
    return Math.max(
      0,
      ...[...this.contexts.values()].map((entry) =>
        Number(entry.context.repo.getMeta("sync_duration_ms") || 0),
      ),
    );
  }
  get pendingPaths(): number {
    return [...this.contexts.values()].reduce(
      (n, entry) => n + entry.context.watcher.pendingCount,
      0,
    );
  }

  private isEntryStale(entry: Entry): boolean {
    if (entry.dbPath === ":memory:") return false;
    const current = readDbIdentity(entry.dbPath);
    if (!current || !entry.dbIdentity) return true;
    return (
      current.dev !== entry.dbIdentity.dev ||
      current.ino !== entry.dbIdentity.ino
    );
  }

  /** Return true if a cached context exists for rawRoot and its SQLite file was replaced or removed. */
  public isStale(rawRoot: string): boolean {
    let root = rawRoot;
    try {
      root = realpathSync(rawRoot);
    } catch {
      // Keep rawRoot if path does not exist on disk yet.
    }
    const entry = this.contexts.get(root);
    return entry ? this.isEntryStale(entry) : false;
  }

  /** Inspect an active context synchronously without renewing or creating it. */
  peek(rawRoot: string): WorkspaceContext | undefined {
    let root = rawRoot;
    try {
      root = realpathSync(rawRoot);
    } catch {
      // Keep rawRoot if path does not exist on disk yet.
    }
    return this.contexts.get(root)?.context;
  }

  async runInWorkspace<T>(
    ctx: WorkspaceContext,
    work: (prepared: WorkspaceContext) => Promise<T>,
    {
      signal,
      isDomainRegistration = false,
      mode = "read",
      onSync,
      retried = false,
    }: {
      signal?: AbortSignal;
      isDomainRegistration?: boolean;
      mode?: "read" | "write";
      onSync?: () => void;
      retried?: boolean;
    } = {},
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) throw new Error("Septum server is shutting down");
    const current = this.contexts.get(ctx.root);
    if (
      this.staleDisposedContexts.has(ctx) ||
      (current && current.context === ctx && this.isEntryStale(current))
    ) {
      if (retried) {
        throw new Error(
          `Workspace database for '${ctx.root}' remained stale after re-acquiring context.`,
        );
      }
      const freshLease = this.acquire(ctx.root, current?.acquireOptions);
      try {
        return await this.runInWorkspace(freshLease.context, work, {
          signal,
          isDomainRegistration,
          mode,
          onSync,
          retried: true,
        });
      } finally {
        freshLease.release();
      }
    }
    if (this.activeRequests >= RESOURCE_LIMITS.maxQueuePending) {
      throw new WorkspaceBusyError(
        `Server is busy: workspace request limit (${RESOURCE_LIMITS.maxQueuePending}) exceeded.`,
      );
    }
    this.activeRequests++;
    try {
      await waitForSharedWork(ctx.ready, signal);
      signal?.throwIfAborted();
      const registrationBeforeDiscovery =
        isDomainRegistration &&
        Object.keys(ctx.config.domains).length === 0 &&
        ctx.repo.getAllDomains().length === 0;
      try {
        if (!registrationBeforeDiscovery) {
          onSync?.();
          await waitForSharedWork(ctx.watcher.flush(false), signal);
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (
          !isDomainRegistration ||
          !(error instanceof DomainRootConflictError)
        )
          throw error;
      }
      // Flush can enqueue work on the same lane. Reload and use policy only after
      // admission, so another queued request cannot change the policy mid-call.
      const runQueued =
        mode === "write" || isDomainRegistration
          ? ctx.queue.runWrite.bind(ctx.queue)
          : ctx.queue.runRead.bind(ctx.queue);
      return await runQueued(async () => {
        if (this.closed) throw new Error("Septum server is shutting down");
        const syncError = ctx.repo.getMeta("sync_error");
        if (
          syncError &&
          !(
            isDomainRegistration &&
            ctx.repo.getMeta("sync_error_code") === "DOMAIN_ROOT_CONFLICT"
          )
        ) {
          throw new Error(
            `Workspace index synchronization failed: ${syncError}`,
          );
        }
        const reloaded = ConfigLoader.loadFromRepository(ctx.repo);
        reloaded.settings.db_path = ctx.config.settings.db_path;
        Object.freeze(reloaded);
        const snapshotCtx: WorkspaceContext = { ...ctx, config: reloaded };
        if (!isDomainRegistration)
          ctx.pipeline.assertDomainOwnership(snapshotCtx.config, ctx.root);
        return work(snapshotCtx);
      }, signal);
    } finally {
      this.activeRequests--;
    }
  }

  acquire(
    rawRoot: string,
    options: { deferDiscovery?: boolean; watch?: boolean } = {},
  ): WorkspaceLease {
    if (this.closed) throw new Error("Septum server is shutting down");
    const root = realpathSync(rawRoot);
    let entry = this.contexts.get(root);
    if (entry && this.isEntryStale(entry)) {
      this.staleDisposedContexts.add(entry.context);
      void this.dispose(entry);
      entry = undefined;
    }
    if (!entry) {
      if (this.contexts.size >= RESOURCE_LIMITS.workspaces) {
        const idle = [...this.contexts.values()]
          .filter(
            (value) =>
              !value.leases &&
              !value.initializing &&
              !value.context.watcher.isBusy,
          )
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!idle)
          throw new Error(
            "Workspace resource limit reached: all workspace slots are busy. Retry after active requests finish.",
          );
        void this.dispose(idle);
      }
      const config = ConfigLoader.load(undefined, root);
      const dbPath = resolveDatabasePath(root, config.settings.db_path);
      const db = new SeptumDatabase(dbPath);
      const dbIdentity = readDbIdentity(dbPath);
      try {
        const repo = new SeptumRepository(db.raw);
        const pipeline = new IngestionPipeline(repo, root);
        const evaluator = new BoundaryEvaluator(
          repo,
          new ModuleResolver(root, repo),
        );
        const abort = new AbortController();
        const queue = new ReadWriteWorkQueue();
        const ready = queue.runWrite(async () => {
          abort.signal.throwIfAborted();
          // An explicit first registration chooses ownership before discovery.
          if (
            options.deferDiscovery &&
            Object.keys(config.domains).length === 0 &&
            repo.getAllDomains().length === 0
          )
            return;
          try {
            await pipeline.run(config, {
              verifyContent: true,
              preserveOnFingerprintMismatch:
                repo.getMeta("sync_state") === "complete",
              signal: abort.signal,
            });
          } catch (error) {
            // Keep a conflicting legacy workspace open for explicit domain repair.
            // Its index remains in error and cannot serve normal tool requests.
            if (!(error instanceof DomainRootConflictError)) throw error;
          }
        });
        const watcher = new WorkspaceWatcher(
          root,
          repo,
          pipeline,
          ready,
          queue,
          this.budget,
          () => {
            const loaded = ConfigLoader.loadFromRepository(repo);
            loaded.settings.db_path = config.settings.db_path;
            return loaded;
          },
          options.watch ?? true,
        );
        entry = {
          context: {
            root,
            config,
            db,
            repo,
            evaluator,
            pipeline,
            ready,
            watcher,
            queue,
          },
          leases: 0,
          lastUsed: this.now(),
          initializing: true,
          abort,
          dbPath,
          dbIdentity,
          acquireOptions: options,
        };
        this.contexts.set(root, entry);
        const initialized = entry;
        void ready.then(
          () => {
            initialized.initializing = false;
          },
          () => {
            initialized.initializing = false;
            void this.dispose(initialized);
          },
        );
      } catch (error) {
        db.close();
        throw error;
      }
    }
    this.lastRoot = root;
    entry.leases++;
    entry.lastUsed = this.now();
    const leased = entry;
    let released = false;
    return {
      context: entry.context,
      release: () => {
        if (!released) {
          released = true;
          leased.leases--;
          leased.lastUsed = this.now();
        }
      },
    };
  }

  private dispose(entry: Entry): Promise<void> {
    if (entry.disposal) return entry.disposal;
    if (this.contexts.get(entry.context.root) === entry)
      this.contexts.delete(entry.context.root);
    entry.abort.abort();
    const idle =
      !entry.leases && !entry.initializing && !entry.context.watcher.isBusy;
    const stop = entry.context.watcher.close();
    // Eviction of an idle context closes its database before admitting another.
    if (idle) entry.context.db.close();
    const disposal = stop.then(async () => {
      if (!idle) {
        await entry.context.queue.drain();
        entry.context.db.close();
      }
    });
    entry.disposal = disposal;
    this.disposals.add(disposal);
    void disposal
      .finally(() => this.disposals.delete(disposal))
      .catch((error) =>
        SeptumTelemetry.recordSystemEvent({
          level: "WARN",
          component: "workspace_manager",
          event: "workspace_disposal_failed",
          fields: { message: String(error).slice(0, 256) },
          workspaceRoot: entry.context.root,
        }),
      );
    return disposal;
  }

  async expireIdle(): Promise<void> {
    const expired = [...this.contexts.values()].filter(
      (entry) =>
        !entry.leases &&
        !entry.initializing &&
        !entry.context.watcher.isBusy &&
        this.now() - entry.lastUsed >= RESOURCE_LIMITS.workspaceIdleMs,
    );
    await Promise.all(expired.map((entry) => this.dispose(entry)));
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.idleTimer);
    const pending = [...this.contexts.values()].map((entry) =>
      this.dispose(entry),
    );
    this.closing = Promise.allSettled([...pending, ...this.disposals]).then(
      (results) => {
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      },
    );
    return this.closing;
  }
}
