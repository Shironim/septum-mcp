import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { initializeDatabaseSchema } from "./schema.ts";

const BUSY_TIMEOUT_MS = 15000;
const BUSY_RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string; message?: string };
  return err.code === "SQLITE_BUSY" || /database is locked/i.test(err.message ?? "");
}

function runWithBusyRetry<T>(fn: () => T, timeoutMs = BUSY_TIMEOUT_MS): T {
  const deadline = Date.now() + timeoutMs;
  let delayMs = 5;
  while (true) {
    try {
      return fn();
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      const jitter = Math.floor(Math.random() * 5);
      Atomics.wait(BUSY_RETRY_SLEEP_BUF, 0, 0, delayMs + jitter);
      delayMs = Math.min(delayMs * 2, 50);
    }
  }
}

export class SeptumDatabase {
  private db: Database;
  private dbPath: string;

  constructor(dbPath: string = ".septum/septum.db") {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = dirname(dbPath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      if (basename(dir) === ".septum") {
        const localGitignore = join(dir, ".gitignore");
        if (!existsSync(localGitignore)) {
          try {
            writeFileSync(localGitignore, "*\n", "utf-8");
          } catch {
            // Non-fatal if directory is read-only; DB creation will surface real I/O errors.
          }
        }
      }
    }

    try {
      this.db = new Database(dbPath, { create: true });
      this.configurePragmas();
      this.initSchema();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/not a database|database disk image is malformed|file is not a database|malformed database schema/i.test(message)) {
        throw new Error(`SQLite database at '${dbPath}' appears corrupt: ${message}. Stop Septum, back up the database and any matching -wal/-shm files, then diagnose or restore the backup manually. Septum did not remove or replace the files.`);
      }
      throw error;
    }
  }

  private configurePragmas(): void {
    // Install busy_timeout first so subsequent pragmas wait instead of failing immediately with SQLITE_BUSY.
    this.db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
    // Switching DELETE -> WAL can still return SQLITE_BUSY immediately under concurrent DB creation.
    runWithBusyRetry(() => {
      const journalMode = this.db.query<{ journal_mode: string }, []>("PRAGMA journal_mode;").get()?.journal_mode;
      if (journalMode?.toLowerCase() !== "wal") {
        this.db.run("PRAGMA journal_mode = WAL;");
      }
    });
    this.db.run("PRAGMA foreign_keys = ON;");
    this.db.run("PRAGMA synchronous = NORMAL;");
    this.db.run("PRAGMA temp_store = MEMORY;");
    this.db.run("PRAGMA cache_size = -16000;");
    this.db.run("PRAGMA mmap_size = 67108864;");
  }

  private initSchema(): void {
    runWithBusyRetry(() => initializeDatabaseSchema(this.db));
  }

  public get raw(): Database {
    return this.db;
  }

  public close(): void {
    this.db.close();
  }

  public transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  public checkpoint(): void {
    try {
      this.db.run("PRAGMA wal_checkpoint(PASSIVE);");
    } catch {
      // Ignore if locked or busy
    }
  }
}
