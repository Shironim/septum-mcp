import {
  existsSync,
  lstatSync,
  readdirSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { join, relative, resolve, isAbsolute } from "node:path";
import type { ValidatedSeptumConfig } from "../core/config/schema.ts";
import { SeptumTelemetry } from "../core/telemetry/telemetry.ts";
import {
  rebuildSliceCatalog,
  type SliceCatalogRepository,
} from "../core/resolver/slice-catalog.ts";
import { ASTParserEngine } from "../core/parser/tree-sitter.ts";
import { isResolutionInput } from "../core/resolver/interpretation-inputs.ts";
import { shouldIgnoreSourcePath } from "../core/resources/ignore.ts";
import { RESOURCE_LIMITS } from "../core/resources/limits.ts";
import type { WorkQueue } from "../core/resources/work-queue.ts";

export interface WatcherRepository extends SliceCatalogRepository {
  bumpWorkspaceRevision(): void;
}

export interface WatcherPipeline {
  run(
    config: ValidatedSeptumConfig,
    options?: {
      verifyContent?: boolean;
      preserveOnFingerprintMismatch?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<unknown>;
  ingestFile(filePath: string, config: ValidatedSeptumConfig): Promise<boolean>;
  removeFile(filePath: string): unknown;
  refreshDependencyTargets(
    config: ValidatedSeptumConfig,
    options?: { fullRefresh?: boolean; updatedPaths?: ReadonlySet<string> },
  ): unknown;
}

export interface WatchBudgetSlot {
  take(): boolean;
  release(): void;
}

export class WatchBudget {
  count = 0;
  constructor(private readonly limit = RESOURCE_LIMITS.watches) {}
  take(): boolean {
    if (this.count >= this.limit) return false;
    this.count++;
    return true;
  }
  release(): void {
    this.count--;
  }
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

export class WorkspaceWatcher {
  private watches = new Map<string, FSWatcher>();
  private pending = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> | null = null;
  private auditReconciliation?: Promise<void>;
  private closed = false;
  private reconcile = false;
  private lastVerify = 0;
  private abort = new AbortController();
  private closing: Promise<void> | null = null;
  private config: ValidatedSeptumConfig;
  mode: "native" | "polling" | "git_index" = "native";

  constructor(
    private readonly root: string,
    private readonly repo: WatcherRepository,
    private readonly pipeline: WatcherPipeline,
    private readonly ready: Promise<void>,
    private readonly queue: WorkQueue,
    private readonly budget: WatchBudgetSlot,
    private readonly loadConfig: () => ValidatedSeptumConfig,
    private readonly enableWatch: boolean = true,
  ) {
    this.config = this.loadConfig();
    if (this.enableWatch) {
      this.registerDirectories();
      // Periodic content verification also protects native watchers from missed events.
      this.poll = setInterval(() => {
        void this.flush(false).catch((error) => this.recordError(error));
      }, RESOURCE_LIMITS.pollMs);
      this.poll.unref();
    } else {
      this.mode = "polling";
    }
  }

  get isBusy(): boolean {
    return this.flushing !== null;
  }
  get pendingCount(): number {
    return this.pending.size;
  }
  get watchCount(): number {
    return this.watches.size;
  }

  private recordError(error: unknown): void {
    if (!this.closed) this.repo.setMeta("sync_error", String(error));
  }

  private clearWatches(): void {
    for (const watcher of this.watches.values()) {
      watcher.close();
      this.budget.release();
    }
    this.watches.clear();
  }

  private fallback(error: unknown): void {
    this.clearWatches();
    this.mode = "polling";
    this.repo.setMeta("watcher_mode", "polling");
    SeptumTelemetry.recordSystemEvent({
      level: "WARN",
      component: "watcher",
      event: "watcher_polling_fallback",
      fields: { message: String(error).slice(0, 256) },
      workspaceRoot: this.root,
    });
  }

  private switchToGitIndexOrFallback(error: unknown): void {
    const gitDir = join(this.root, ".git");
    if (existsSync(join(gitDir, "index"))) {
      this.clearWatches();
      try {
        if (this.budget.take()) {
          const watcher = watch(
            gitDir,
            { recursive: false },
            (_event, filename) => {
              if (!filename || filename === "index" || filename === "HEAD") {
                this.reconcile = true;
                this.schedule();
              }
            },
          );
          this.watches.set(gitDir, watcher);
          watcher.on("error", (err) => {
            if (!this.closed) {
              this.fallback(err);
              this.reconcile = true;
              this.schedule();
            }
          });
          this.mode = "git_index";
          this.repo.setMeta("watcher_mode", "git_index");
          return;
        }
      } catch {
        // Fall through to polling fallback if .git watch cannot be opened.
      }
    }
    this.fallback(error);
  }

  private registerDirectories(): void {
    if (this.closed || this.mode === "polling" || this.mode === "git_index")
      return;
    const config = this.loadConfig();
    this.config = config;
    const seen = new Set<string>();
    const stack = [this.root];
    try {
      while (stack.length) {
        const dir = stack.pop()!;
        const rel = relative(this.root, dir).replace(/\\/g, "/");
        if (rel && shouldIgnoreSourcePath(rel, config.settings.ignore_patterns))
          continue;
        let stat;
        try {
          stat = lstatSync(dir);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ENOENT" || code === "EACCES") continue;
          throw error;
        }
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        seen.add(dir);
        if (seen.size > RESOURCE_LIMITS.largeRepoDirThreshold) {
          this.switchToGitIndexOrFallback(
            new Error(
              `Large repo directory count exceeded ${RESOURCE_LIMITS.largeRepoDirThreshold}`,
            ),
          );
          return;
        }
        if (!this.watches.has(dir)) {
          if (!this.budget.take())
            throw new Error(
              `Native watch limit ${RESOURCE_LIMITS.watches} reached`,
            );
          let watcher: FSWatcher;
          try {
            watcher = watch(dir, { recursive: false }, (_event, filename) => {
              if (filename)
                this.notify(
                  relative(this.root, join(dir, String(filename))).replace(
                    /\\/g,
                    "/",
                  ),
                );
              else {
                this.reconcile = true;
                this.schedule();
              }
            });
          } catch (error) {
            this.budget.release();
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code === "ENOENT" || code === "EACCES") {
              seen.delete(dir);
              continue;
            }
            throw error;
          }
          this.watches.set(dir, watcher);
          watcher.on("error", (error) => {
            if (!this.closed) {
              this.fallback(error);
              this.reconcile = true;
              this.schedule();
            }
          });
        }
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code === "ENOENT" || code === "EACCES") continue;
          throw error;
        }
        for (const entry of entries) {
          if (entry.isDirectory() && !entry.isSymbolicLink()) {
            const childDir = join(dir, entry.name);
            const childRel = relative(this.root, childDir).replace(/\\/g, "/");
            if (
              shouldIgnoreSourcePath(childRel, config.settings.ignore_patterns)
            )
              continue;
            // Semantic inputs may live outside registered domain roots.
            // The shared watch budget still bounds this workspace inventory.
            stack.push(childDir);
          }
        }
      }
      for (const [dir, watcher] of this.watches) {
        if (!seen.has(dir)) {
          watcher.close();
          this.watches.delete(dir);
          this.budget.release();
        }
      }
      this.repo.setMeta("watcher_mode", "native");
    } catch (error) {
      this.switchToGitIndexOrFallback(error);
    }
  }

  notify(filename: string): void {
    if (this.closed || this.reconcile) return;
    const norm = filename.replace(/\\/g, "/");
    const target = resolve(this.root, norm);
    const rel = relative(this.root, target);
    if (
      isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith("../") ||
      shouldIgnoreSourcePath(norm, this.config.settings.ignore_patterns)
    )
      return;
    let directory = this.watches.has(target);
    try {
      directory ||= lstatSync(target).isDirectory();
    } catch {
      /* deletion */
    }
    if (directory || isResolutionInput(norm)) {
      this.reconcile = true;
      this.pending.clear();
    } else if (ASTParserEngine.isSourceFile(norm)) {
      if (this.pending.size >= RESOURCE_LIMITS.pendingPaths) {
        this.reconcile = true;
        this.pending.clear();
      } else this.pending.add(norm);
    } else return;
    this.schedule();
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(false).catch((error) => this.recordError(error));
    }, RESOURCE_LIMITS.debounceMs);
  }

  reconcileForAudit(): Promise<void> {
    if (!this.auditReconciliation) {
      this.auditReconciliation = this.flush(true).finally(() => {
        this.auditReconciliation = undefined;
      });
    }
    return this.auditReconciliation;
  }

  async flush(forceVerify = true, signal?: AbortSignal): Promise<void> {
    if (this.closed) return;
    // Let already-ready FS notifications arrive before inspecting pending work.
    // MCP requests and native watcher events can be queued in the same turn.
    await new Promise<void>((done) => setImmediate(done));
    if (this.closed) return;
    signal?.throwIfAborted();
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.flushing) {
      await awaitWithSignal(this.flushing, signal);
      signal?.throwIfAborted();
      if (forceVerify || this.pending.size || this.reconcile)
        return this.flush(forceVerify, signal);
      return;
    }
    // SV-07: forceVerify forces verification in both native and polling modes
    const verify =
      forceVerify ||
      this.mode === "polling" ||
      Date.now() - this.lastVerify >= RESOURCE_LIMITS.verifyMs;
    const poll = this.mode === "polling";
    if (
      !poll &&
      !verify &&
      !this.reconcile &&
      !this.pending.size &&
      !this.repo.getMeta("sync_error") &&
      this.repo.getMeta("resolved_targets_dirty") !== "1" &&
      this.repo.getMeta("slices_dirty") !== "1"
    )
      return;
    const active = this.queue
      .run(async () => {
        await this.ready;
        this.abort.signal.throwIfAborted();
        const config = this.loadConfig();
        if (
          poll ||
          verify ||
          this.reconcile ||
          this.repo.getMeta("sync_error")
        ) {
          this.reconcile = false;
          this.pending.clear();
          await this.pipeline.run(config, {
            verifyContent: verify,
            preserveOnFingerprintMismatch: !forceVerify,
            signal: this.abort.signal,
          });
          if (verify) this.lastVerify = Date.now();
          if (this.enableWatch) this.registerDirectories();
        }
        let sourceEvents = false;
        const updatedPaths = new Set<string>();
        let removedAny = false;
        while (this.pending.size) {
          sourceEvents = true;
          const paths = [...this.pending];
          this.pending.clear();
          for (const filename of paths) {
            this.abort.signal.throwIfAborted();
            const target = resolve(this.root, filename);
            if (existsSync(target)) {
              if (await this.pipeline.ingestFile(target, config)) {
                updatedPaths.add(filename);
              }
            } else {
              this.pipeline.removeFile(filename);
              removedAny = true;
            }
          }
        }
        if (
          sourceEvents ||
          this.repo.getMeta("resolved_targets_dirty") === "1"
        ) {
          this.pipeline.refreshDependencyTargets(config, {
            fullRefresh: removedAny,
            updatedPaths,
          });
        }
        if (this.repo.getMeta("slices_dirty") === "1") {
          await rebuildSliceCatalog(this.repo, this.root, {
            ignorePatterns: config.settings.ignore_patterns,
            signal: this.abort.signal,
          });
          this.repo.bumpWorkspaceRevision();
        } else if (sourceEvents) {
          await this.pipeline.run(config, { signal: this.abort.signal });
        }
      }, this.abort.signal)
      .finally(() => {
        if (this.flushing === active) this.flushing = null;
      });
    this.flushing = active;
    // Prevent unhandled rejection if the initiating caller aborts before the shared flush settles.
    active.catch(() => {});
    await awaitWithSignal(active, signal);
    // A directory event during sync must not be lost behind the coalesced flush.
    if (!this.closed && (this.reconcile || this.pending.size))
      await this.flush(false, signal);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.abort.abort();
    if (this.timer) clearTimeout(this.timer);
    if (this.poll) clearInterval(this.poll);
    this.clearWatches();
    this.pending.clear();
    this.closing = Promise.allSettled([this.ready, this.flushing]).then(
      () => {},
    );
    return this.closing;
  }
}
