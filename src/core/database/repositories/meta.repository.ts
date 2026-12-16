import type { Database } from "bun:sqlite";

export class MetaRepository {
  constructor(private db: Database) {}

  public getMeta(key: string): string | null {
    const row = this.db
      .query<{ value: string }, [string]>(
        "SELECT value FROM repo_meta WHERE key = ?",
      )
      .get(key);
    return row ? row.value : null;
  }

  public setMeta(key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO repo_meta (key, value, updated_at) 
         VALUES (?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      )
      .run(key, value);
  }

  public getIntMeta(key: string, fallback = 0): number {
    const raw = this.getMeta(key);
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }

  public bumpIntMeta(key: string): number {
    const row = this.db
      .query<{ next: number }, [string]>(
        `INSERT INTO repo_meta (key, value, updated_at)
         VALUES (?, '1', CURRENT_TIMESTAMP)
         ON CONFLICT(key) DO UPDATE SET
           value = CAST(COALESCE(CAST(repo_meta.value AS INTEGER), 0) + 1 AS TEXT),
           updated_at = CURRENT_TIMESTAMP
         RETURNING CAST(value AS INTEGER) AS next`,
      )
      .get(key);
    return row ? row.next : 1;
  }

  public getAllMeta(): Record<string, string> {
    const rows = this.db
      .query<{ key: string; value: string }, []>(
        "SELECT key, value FROM repo_meta",
      )
      .all();
    const result: Record<string, string> = {};
    for (const r of rows) {
      result[r.key] = r.value;
    }
    return result;
  }
}
