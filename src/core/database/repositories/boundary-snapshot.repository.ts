import type { Database } from "bun:sqlite";
import type { BoundaryViolation } from "../../../types/index.ts";

export interface StoredBoundarySnapshotItem extends BoundaryViolation {
  fingerprint: string;
}

export interface BoundarySnapshotRecord {
  snapshot_key: string;
  scope: "all" | "domain";
  domain: string | null;
  workspace_revision: number;
  enforcement_mode: string;
  is_partial: boolean;
  partial_reasons: string[];
  violations: StoredBoundarySnapshotItem[];
  warnings: StoredBoundarySnapshotItem[];
  created_at: string;
}

interface BoundarySnapshotRow {
  snapshot_key: string;
  scope: string;
  domain: string | null;
  workspace_revision: number;
  enforcement_mode: string;
  is_partial: number;
  partial_reasons_json: string;
  violations_json: string;
  warnings_json: string;
  created_at: string;
}

function toIsoUtcSeconds(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class BoundarySnapshotRepository {
  constructor(private db: Database) {}

  public saveSnapshot(params: {
    snapshot_key: string;
    scope: "all" | "domain";
    domain?: string | null;
    workspace_revision: number;
    enforcement_mode: string;
    is_partial: boolean;
    partial_reasons: string[];
    violations: StoredBoundarySnapshotItem[];
    warnings: StoredBoundarySnapshotItem[];
  }): BoundarySnapshotRecord {
    const createdAt = toIsoUtcSeconds();
    this.db
      .query(
        `INSERT INTO boundary_snapshots (
          snapshot_key,
          scope,
          domain,
          workspace_revision,
          enforcement_mode,
          is_partial,
          partial_reasons_json,
          violations_json,
          warnings_json,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(snapshot_key) DO UPDATE SET
          scope = excluded.scope,
          domain = excluded.domain,
          workspace_revision = excluded.workspace_revision,
          enforcement_mode = excluded.enforcement_mode,
          is_partial = excluded.is_partial,
          partial_reasons_json = excluded.partial_reasons_json,
          violations_json = excluded.violations_json,
          warnings_json = excluded.warnings_json,
          created_at = excluded.created_at`,
      )
      .run(
        params.snapshot_key,
        params.scope,
        params.domain ?? null,
        params.workspace_revision,
        params.enforcement_mode,
        params.is_partial ? 1 : 0,
        JSON.stringify(params.partial_reasons),
        JSON.stringify(params.violations),
        JSON.stringify(params.warnings),
        createdAt,
      );

    return {
      snapshot_key: params.snapshot_key,
      scope: params.scope,
      domain: params.domain ?? null,
      workspace_revision: params.workspace_revision,
      enforcement_mode: params.enforcement_mode,
      is_partial: params.is_partial,
      partial_reasons: params.partial_reasons,
      violations: params.violations,
      warnings: params.warnings,
      created_at: createdAt,
    };
  }

  public getSnapshot(snapshotKey: string): BoundarySnapshotRecord | null {
    const row = this.db
      .query<BoundarySnapshotRow, [string]>(
        `SELECT snapshot_key, scope, domain, workspace_revision, enforcement_mode,
                is_partial, partial_reasons_json, violations_json, warnings_json, created_at
         FROM boundary_snapshots
         WHERE snapshot_key = ?`,
      )
      .get(snapshotKey);

    if (!row) return null;

    return {
      snapshot_key: row.snapshot_key,
      scope: row.scope === "domain" ? "domain" : "all",
      domain: row.domain,
      workspace_revision: row.workspace_revision,
      enforcement_mode: row.enforcement_mode,
      is_partial: Boolean(row.is_partial),
      partial_reasons: JSON.parse(row.partial_reasons_json || "[]") as string[],
      violations: JSON.parse(
        row.violations_json || "[]",
      ) as StoredBoundarySnapshotItem[],
      warnings: JSON.parse(
        row.warnings_json || "[]",
      ) as StoredBoundarySnapshotItem[],
      created_at: row.created_at,
    };
  }

  public deleteSnapshot(snapshotKey: string): boolean {
    const result = this.db
      .query("DELETE FROM boundary_snapshots WHERE snapshot_key = ?")
      .run(snapshotKey);
    return result.changes > 0;
  }
}
