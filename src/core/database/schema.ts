import type { Database } from "bun:sqlite";
import { computeSymbolLeafName } from "./repositories/symbol.repository.ts";

const CURRENT_SCHEMA_VERSION = 5;

export const TABLE_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS domains (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    root_path TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'module',
    allowed_deps_json TEXT NOT NULL DEFAULT '[]',
    forbidden_deps_json TEXT NOT NULL DEFAULT '[]',
    archetypes_json TEXT NOT NULL DEFAULT '{}',
    layer_policy_json TEXT NOT NULL DEFAULT '[]',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`,

  `CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain_id INTEGER NOT NULL,
    path TEXT NOT NULL UNIQUE,
    archetype TEXT NOT NULL DEFAULT 'unknown',
    content_hash TEXT NOT NULL,
    line_count INTEGER NOT NULL DEFAULT 0,
    mtime_ms INTEGER NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    last_scanned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (domain_id) REFERENCES domains(id) ON DELETE CASCADE
  );`,

  `CREATE TABLE IF NOT EXISTS symbols (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    file_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    leaf_name TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    signature TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'public',
    line_start INTEGER NOT NULL DEFAULT 0,
    line_end INTEGER NOT NULL DEFAULT 0,
    line_count INTEGER NOT NULL DEFAULT 1,
    nesting_depth INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
  );`,

  `CREATE TABLE IF NOT EXISTS dependencies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_file_id INTEGER NOT NULL,
    target_symbol_or_path TEXT NOT NULL,
    import_statement TEXT NOT NULL,
    line_number INTEGER NOT NULL DEFAULT 0,
    is_external BOOLEAN NOT NULL DEFAULT 0,
    resolved_target_file TEXT,
    FOREIGN KEY (source_file_id) REFERENCES files(id) ON DELETE CASCADE
  );`,

  `CREATE TABLE IF NOT EXISTS vertical_slices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    domain_id INTEGER,
    feature_key TEXT,
    http_method TEXT NOT NULL,
    route_uri TEXT NOT NULL,
    route_name TEXT,
    controller_class TEXT NOT NULL,
    action_name TEXT NOT NULL,
    controller_file TEXT,
    controller_line INTEGER DEFAULT 0,
    architecture_style TEXT NOT NULL DEFAULT 'clean',
    entry_kind TEXT NOT NULL DEFAULT 'http_route',
    execution_chain_json TEXT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (domain_id) REFERENCES domains(id) ON DELETE CASCADE
  );`,

  `CREATE TABLE IF NOT EXISTS repo_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  );`,

  `CREATE TABLE IF NOT EXISTS boundary_snapshots (
    snapshot_key TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    domain TEXT,
    workspace_revision INTEGER NOT NULL DEFAULT 0,
    enforcement_mode TEXT NOT NULL,
    is_partial INTEGER NOT NULL DEFAULT 0,
    partial_reasons_json TEXT NOT NULL DEFAULT '[]',
    violations_json TEXT NOT NULL DEFAULT '[]',
    warnings_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL CHECK(created_at IS strftime('%Y-%m-%dT%H:%M:%SZ', created_at))
  );`,
];

const INDEX_STATEMENTS = [
  "CREATE INDEX IF NOT EXISTS idx_domains_name ON domains(name);",
  "CREATE INDEX IF NOT EXISTS idx_files_domain_id ON files(domain_id, id);",
  "CREATE INDEX IF NOT EXISTS idx_files_path ON files(path);",
  "CREATE INDEX IF NOT EXISTS idx_symbols_file_id ON symbols(file_id);",
  "CREATE INDEX IF NOT EXISTS idx_symbols_file_lines ON symbols(file_id, line_start, line_end);",
  "CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);",
  "CREATE INDEX IF NOT EXISTS idx_symbols_leaf_name ON symbols(leaf_name);",
  "CREATE INDEX IF NOT EXISTS idx_symbols_kind ON symbols(kind);",
  "CREATE INDEX IF NOT EXISTS idx_dependencies_source ON dependencies(source_file_id);",
  "CREATE INDEX IF NOT EXISTS idx_dependencies_target ON dependencies(target_symbol_or_path);",
  "CREATE INDEX IF NOT EXISTS idx_dependencies_resolved_target ON dependencies(resolved_target_file);",
  "CREATE INDEX IF NOT EXISTS idx_dependencies_is_external ON dependencies(is_external, source_file_id);",
  "CREATE INDEX IF NOT EXISTS idx_slices_route_uri ON vertical_slices(route_uri);",
  "CREATE INDEX IF NOT EXISTS idx_slices_route_name ON vertical_slices(route_name);",
  "CREATE INDEX IF NOT EXISTS idx_slices_controller ON vertical_slices(controller_class, action_name);",
  "CREATE INDEX IF NOT EXISTS idx_slices_domain_id ON vertical_slices(domain_id);",
];

const DROP_ALL_TABLES = `
  DROP TABLE IF EXISTS environment_nodes;
  DROP TABLE IF EXISTS environment_topology;
  DROP TABLE IF EXISTS boundary_snapshots;
  DROP TABLE IF EXISTS repo_meta;
  DROP TABLE IF EXISTS vertical_slices;
  DROP TABLE IF EXISTS dependencies;
  DROP TABLE IF EXISTS symbols;
  DROP TABLE IF EXISTS files;
  DROP TABLE IF EXISTS domains;
`;

const EXPECTED_TABLES = TABLE_STATEMENTS.map((sql) => {
  const match = sql.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)/i);
  if (!match?.[1])
    throw new Error(`Unable to extract table name from statement: ${sql}`);
  return match[1];
});

const EXPECTED_INDEXES = INDEX_STATEMENTS.map((sql) => {
  const match = sql.match(/CREATE INDEX IF NOT EXISTS\s+(\w+)/i);
  if (!match?.[1])
    throw new Error(`Unable to extract index name from statement: ${sql}`);
  return match[1];
});

function isSchemaCurrent(db: Database): boolean {
  const versionRow = db
    .query<{ user_version: number }, []>("PRAGMA user_version;")
    .get();
  if ((versionRow?.user_version ?? 0) !== CURRENT_SCHEMA_VERSION) {
    return false;
  }

  const existingObjects = db
    .query<{ type: string; name: string }, []>(
      "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')",
    )
    .all();
  const existingTables = new Set(
    existingObjects.filter((o) => o.type === "table").map((o) => o.name),
  );
  const existingIndexes = new Set(
    existingObjects.filter((o) => o.type === "index").map((o) => o.name),
  );

  if (EXPECTED_TABLES.some((name) => !existingTables.has(name))) return false;
  if (EXPECTED_INDEXES.some((name) => !existingIndexes.has(name))) return false;

  const domCols = db
    .query<{ name: string }, []>("PRAGMA table_info(domains);")
    .all();
  if (!domCols.some((col) => col.name === "role")) return false;
  if (!domCols.some((col) => col.name === "layer_policy_json")) return false;

  const depCols = db
    .query<{ name: string }, []>("PRAGMA table_info(dependencies);")
    .all();
  if (!depCols.some((col) => col.name === "resolved_target_file")) return false;

  const symCols = db
    .query<{ name: string }, []>("PRAGMA table_info(symbols);")
    .all();
  if (!symCols.some((col) => col.name === "leaf_name")) return false;

  return true;
}

export function initializeDatabaseSchema(db: Database): void {
  if (isSchemaCurrent(db)) {
    return;
  }

  db.transaction(() => {
    const versionRow = db
      .query<{ user_version: number }, []>("PRAGMA user_version;")
      .get();
    const userVersion = versionRow?.user_version ?? 0;

    if (userVersion !== 0 && userVersion !== CURRENT_SCHEMA_VERSION) {
      // Outdated schema versions are cleanly dropped and recreated
      db.run(DROP_ALL_TABLES);
    }

    for (const tableSql of TABLE_STATEMENTS) {
      db.run(tableSql);
    }

    const domCols = db
      .query<{ name: string }, []>("PRAGMA table_info(domains);")
      .all();
    if (!domCols.some((col) => col.name === "role")) {
      db.run(
        "ALTER TABLE domains ADD COLUMN role TEXT NOT NULL DEFAULT 'module';",
      );
    }
    if (!domCols.some((col) => col.name === "layer_policy_json")) {
      db.run(
        "ALTER TABLE domains ADD COLUMN layer_policy_json TEXT NOT NULL DEFAULT '[]';",
      );
    }

    // Additive migration for existing v5 databases without resolved_target_file column
    const depCols = db
      .query<{ name: string }, []>("PRAGMA table_info(dependencies);")
      .all();
    if (!depCols.some((col) => col.name === "resolved_target_file")) {
      db.run("ALTER TABLE dependencies ADD COLUMN resolved_target_file TEXT;");
    }

    // Additive migration for existing v5 databases without symbols.leaf_name column
    const symCols = db
      .query<{ name: string }, []>("PRAGMA table_info(symbols);")
      .all();
    if (!symCols.some((col) => col.name === "leaf_name")) {
      db.run(
        "ALTER TABLE symbols ADD COLUMN leaf_name TEXT NOT NULL DEFAULT '';",
      );
      const rows = db
        .query<{ id: number; name: string }, []>(
          "SELECT id, name FROM symbols WHERE leaf_name = ''",
        )
        .all();
      if (rows.length > 0) {
        const updateStmt = db.query(
          "UPDATE symbols SET leaf_name = ? WHERE id = ?",
        );
        for (const row of rows) {
          updateStmt.run(computeSymbolLeafName(row.name), row.id);
        }
      }
    }

    for (const indexSql of INDEX_STATEMENTS) {
      db.run(indexSql);
    }

    db.run(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
  }).immediate();
}
