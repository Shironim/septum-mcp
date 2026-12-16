import type { Database } from "bun:sqlite";
import type { DomainConfig, DomainRecord } from "../../../types/index.ts";
import {
  domainNameKey,
  domainRootIdentity,
  DomainRootConflictError,
} from "../../domain-ownership.ts";

export class DomainRepository {
  constructor(private db: Database) {}

  public upsertDomain(
    name: string,
    config: DomainConfig,
    workspaceRoot?: string,
  ): number {
    return this.db
      .transaction(() => {
        const normalizedName = name.trim();
        const root =
          workspaceRoot ??
          this.db
            .query<{ value: string }, []>(
              "SELECT value FROM repo_meta WHERE key='workspace_root'",
            )
            .get()?.value ??
          process.cwd();
        const claims = Object.fromEntries(
          this.getAllDomains()
            .filter(
              (domain) =>
                domainNameKey(domain.name) !== domainNameKey(normalizedName),
            )
            .map((domain) => [domain.name, { root: domain.root_path }]),
        );
        // Validate the proposed root inside the same immediate transaction as the write.
        // Unrelated legacy conflicts can be repaired one domain at a time.
        const proposed = domainRootIdentity(config.root, root);
        for (const [owner, claim] of Object.entries(claims)) {
          if (domainRootIdentity(claim.root, root) === proposed)
            throw new DomainRootConflictError(owner, normalizedName, proposed);
        }
        let existing = this.getDomainByName(normalizedName);

        // MCP-13: If duplicates exist with different casing, consolidate into canonical primary row
        if (existing) {
          const allMatching = this.db
            .query<DomainRecord, [string]>(
              "SELECT * FROM domains WHERE LOWER(name) = LOWER(?) ORDER BY id ASC",
            )
            .all(normalizedName);
          const primary = allMatching[0];
          if (primary && allMatching.length > 1) {
            const fields = [
              ["allowed_dependencies", "allowed_deps_json"],
              ["forbidden_dependencies", "forbidden_deps_json"],
              ["archetypes", "archetypes_json"],
            ] as const;
            for (const [field, column] of fields) {
              if (config[field] !== undefined) continue;
              const values = allMatching.map((row) => {
                const parsed = JSON.parse(row[column]);
                return JSON.stringify(
                  Array.isArray(parsed)
                    ? [...parsed].sort()
                    : Object.entries(parsed).sort(),
                );
              });
              if (new Set(values).size > 1) {
                throw new Error(
                  `Conflicting legacy domain '${normalizedName}': provide '${field}' explicitly before consolidating case variants.`,
                );
              }
            }
            for (const duplicate of allMatching.slice(1)) {
              this.db
                .query("UPDATE files SET domain_id = ? WHERE domain_id = ?")
                .run(primary.id, duplicate.id);
              this.db
                .query(
                  "UPDATE vertical_slices SET domain_id = ? WHERE domain_id = ?",
                )
                .run(primary.id, duplicate.id);
              this.db
                .query("DELETE FROM domains WHERE id = ?")
                .run(duplicate.id);
            }
            existing = primary;
          }
        }

        const targetName = existing ? existing.name : normalizedName;

        // MCP-12: Distinguish absent (undefined -> preserve) from explicit empty ([] -> clear)
        let allowed: string[];
        if (config.allowed_dependencies !== undefined) {
          allowed = config.allowed_dependencies;
        } else if (existing?.allowed_deps_json) {
          try {
            allowed = JSON.parse(existing.allowed_deps_json);
          } catch {
            allowed = [];
          }
        } else {
          allowed = [];
        }

        let forbidden: string[];
        if (config.forbidden_dependencies !== undefined) {
          forbidden = config.forbidden_dependencies;
        } else if (existing?.forbidden_deps_json) {
          try {
            forbidden = JSON.parse(existing.forbidden_deps_json);
          } catch {
            forbidden = [];
          }
        } else {
          forbidden = [];
        }

        let archetypes: Record<string, string>;
        if (config.archetypes !== undefined) {
          archetypes = config.archetypes;
        } else if (existing?.archetypes_json) {
          try {
            archetypes = JSON.parse(existing.archetypes_json);
          } catch {
            archetypes = {};
          }
        } else {
          archetypes = {};
        }

        const role = config.role ?? existing?.role ?? "module";
        let layerPolicy: unknown[];
        if (config.layer_policy !== undefined) {
          layerPolicy = config.layer_policy;
        } else if (existing?.layer_policy_json) {
          try {
            layerPolicy = JSON.parse(existing.layer_policy_json);
          } catch {
            layerPolicy = [];
          }
        } else {
          layerPolicy = [];
        }

        const allowedJson = JSON.stringify(allowed);
        const forbiddenJson = JSON.stringify(forbidden);
        const archetypesJson = JSON.stringify(archetypes);
        const layerPolicyJson = JSON.stringify(layerPolicy);

        const query = `
        INSERT INTO domains (name, root_path, role, allowed_deps_json, forbidden_deps_json, archetypes_json, layer_policy_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          root_path = excluded.root_path,
          role = excluded.role,
          allowed_deps_json = excluded.allowed_deps_json,
          forbidden_deps_json = excluded.forbidden_deps_json,
          archetypes_json = excluded.archetypes_json,
          layer_policy_json = excluded.layer_policy_json,
          updated_at = CURRENT_TIMESTAMP
      `;
        this.db
          .query(query)
          .run(
            targetName,
            config.root,
            role,
            allowedJson,
            forbiddenJson,
            archetypesJson,
            layerPolicyJson,
          );

        const record = this.getDomainByName(targetName);
        return record?.id ?? 0;
      })
      .immediate();
  }

  public getDomainByName(name: string): DomainRecord | null {
    return this.db
      .query<DomainRecord, [string]>("SELECT * FROM domains WHERE name = ?")
      .get(name.trim());
  }

  public getAllDomains(): DomainRecord[] {
    return this.db
      .query<DomainRecord, []>("SELECT * FROM domains ORDER BY name ASC")
      .all();
  }

  /** Delete domains not present in activeNames (case-insensitive) and return removed counts. */
  public pruneDomainsNotIn(activeNames: string[]): {
    prunedDomains: number;
    removedFiles: number;
  } {
    const activeSet = new Set(activeNames.map((n) => n.trim().toLowerCase()));
    return this.db
      .transaction(() => {
        const existing = this.getAllDomains();
        const stale = existing.filter(
          (d) => !activeSet.has(d.name.trim().toLowerCase()),
        );
        if (stale.length === 0) return { prunedDomains: 0, removedFiles: 0 };

        let removedFiles = 0;
        const countFilesStmt = this.db.query<{ cnt: number }, [number]>(
          "SELECT COUNT(*) AS cnt FROM files WHERE domain_id = ?",
        );
        const deleteDomainStmt = this.db.query(
          "DELETE FROM domains WHERE id = ?",
        );
        for (const domain of stale) {
          removedFiles += countFilesStmt.get(domain.id)?.cnt ?? 0;
          deleteDomainStmt.run(domain.id);
        }
        this.removeDanglingDomainReferences(stale.map((d) => d.name));
        return { prunedDomains: stale.length, removedFiles };
      })
      .immediate();
  }

  /** Delete a single domain by name (case-insensitive) and clean dangling policy references. */
  public deleteDomain(name: string): {
    deleted: boolean;
    removedFiles: number;
  } {
    const normalized = name.trim();
    if (!normalized) return { deleted: false, removedFiles: 0 };
    return this.db
      .transaction(() => {
        const target = this.db
          .query<DomainRecord, [string]>(
            "SELECT * FROM domains WHERE LOWER(name) = LOWER(?) LIMIT 1",
          )
          .get(normalized);
        if (!target) return { deleted: false, removedFiles: 0 };

        const removedFiles =
          this.db
            .query<{ cnt: number }, [number]>(
              "SELECT COUNT(*) AS cnt FROM files WHERE domain_id = ?",
            )
            .get(target.id)?.cnt ?? 0;
        this.db.query("DELETE FROM domains WHERE id = ?").run(target.id);
        this.removeDanglingDomainReferences([target.name]);
        return { deleted: true, removedFiles };
      })
      .immediate();
  }

  /** Delete all domains that currently have 0 indexed files and clean dangling policy references. */
  public pruneEmptyDomains(): { prunedDomains: string[] } {
    return this.db
      .transaction(() => {
        const emptyDomains = this.db
          .query<{ id: number; name: string }, []>(
            `SELECT d.id, d.name FROM domains d
           WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.domain_id = d.id)
           ORDER BY d.name ASC`,
          )
          .all();
        if (emptyDomains.length === 0) return { prunedDomains: [] };

        const deleteStmt = this.db.query("DELETE FROM domains WHERE id = ?");
        for (const domain of emptyDomains) {
          deleteStmt.run(domain.id);
        }
        const prunedNames = emptyDomains.map((d) => d.name);
        this.removeDanglingDomainReferences(prunedNames);
        return { prunedDomains: prunedNames };
      })
      .immediate();
  }

  private removeDanglingDomainReferences(removedNames: string[]): void {
    if (removedNames.length === 0) return;
    const removedSet = new Set(removedNames.map((n) => n.trim().toLowerCase()));
    const remaining = this.getAllDomains();
    const updateStmt = this.db.query(
      "UPDATE domains SET allowed_deps_json = ?, forbidden_deps_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    );

    for (const domain of remaining) {
      const allowed: string[] = JSON.parse(domain.allowed_deps_json || "[]");
      const forbidden: string[] = JSON.parse(
        domain.forbidden_deps_json || "[]",
      );
      const nextAllowed = allowed.filter(
        (dep) => !removedSet.has(dep.trim().toLowerCase()),
      );
      const nextForbidden = forbidden.filter(
        (dep) => !removedSet.has(dep.trim().toLowerCase()),
      );
      if (
        nextAllowed.length !== allowed.length ||
        nextForbidden.length !== forbidden.length
      ) {
        updateStmt.run(
          JSON.stringify(nextAllowed),
          JSON.stringify(nextForbidden),
          domain.id,
        );
      }
    }
  }
}
