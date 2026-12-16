---
title: Workspace Lifecycle
description: Policy ownership, SQLite database tables, source synchronization, and watcher coordination.
badge: Guide
---

Septum coordinates domain policy, static AST indexing, and filesystem change tracking per workspace so architecture checks reflect current source files.

---

## Policy & Database Ownership

### SQLite Single Source of Truth (`policy_owner: "database"`)

- `.septum/septum.db` is the sole policy owner (`policy_owner: "database"`). Registered domains, dependency policies (`allowed_dependencies`, `forbidden_dependencies`), folder classifications (`folder_labels`), enforcement mode (`warn` | `strict`), and ignore patterns are all stored in SQLite.
- Registering or updating domains via `septum_map(action: "register")` or classifying non-domain folders via `septum_map(action: "classify")` / `septum classify` writes directly to `.septum/septum.db` and bumps `workspace_revision`.

### Database Location

- Default path: `<workspace_root>/.septum/septum.db`.
- While `settings.db_path` supports custom paths, MCP initialization checks and generated hook wrappers look for `.septum/septum.db` at the default location.

---

## Stored SQLite Tables

The local database operates in WAL mode (`PRAGMA journal_mode = WAL`, with bounded exponential-backoff retry for `SQLITE_BUSY` during concurrent WAL and schema initialization), foreign keys enabled, and schema version `PRAGMA user_version = 5`:

| Table                | Stored Static Facts                                                                                                                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domains`            | Registered domain names, physical roots, and allowed/forbidden dependency policies.                                                                                                                                                |
| `files`              | Workspace-relative paths, content hashes, language metadata, and archetypes.                                                                                                                                                       |
| `symbols`            | Extracted symbol names, leaf names, kinds, signatures, and indexed line spans.                                                                                                                                                     |
| `dependencies`       | Extracted import statements, resolved target references, and source lines.                                                                                                                                                         |
| `vertical_slices`    | Stored static entrypoint records and relationship chains.                                                                                                                                                                          |
| `repo_meta`          | Sync status (`running`, `complete`, `error`), settings JSON, revisions, observed inputs, and diagnostics.                                                                                                                          |
| `boundary_snapshots` | Saved baseline violation/warning snapshots (`snapshot_key`, `scope`, `domain`, `workspace_revision`, `enforcement_mode`, partial flags/reasons, violations, and warnings) used by `septum_boundary` and `septum check --baseline`. |

Database records are a derivative static index, never authoritative application state. If a corrupt database file is encountered, initialization surfaces an error rather than silently overwriting the file.

---

## Source Inventory, Ingestion & Watchers

- **Containment & Ignore Rules:** Source collection applies workspace containment (rejecting escaping symlinks and uncontained paths) and configured ignore patterns. Contained file symlinks are eligible; directory symlinks are not traversed.
- **Warm `git-delta` & Parallel Worker Pool:** Warm `sync` uses $O(\Delta F)$ `git-delta` incremental sync when `last_synced_git_sha` is available (auto-falling back when manifests change or $\Delta F > 2000$), verifies `(size, mtimeMs, ctimeMs, ino)` + content hashes, and uses an adaptive parallel Bun Worker pool (up to 4 workers on `>= 200` parsed files; disable via `SEPTUM_DISABLE_WORKERS=1`).
- **Interpretation Inputs:** Supported manifest and project files (such as `package.json`, `Cargo.toml`, `go.mod`, `Gemfile`, `pyproject.toml`, `requirements*.txt`, Maven/Gradle files, and `.csproj`) trigger watcher reconciliation when modified so static import resolution stays aligned.
- **MCP Workspace Manager & Shared Daemon:** Caches up to 12 active workspaces with active-use leases, coordinates workspace work through a per-workspace `ReadWriteWorkQueue` (allowing concurrent read operations while serializing writes with FIFO fairness), switches to `git_index` watcher mode on large repos (`> 2000` dirs), and runs `septum serve` over a shared per-user daemon (`$XDG_RUNTIME_DIR/septum-mcp/daemon.sock` or `~/.septum/run/daemon.sock`; disable via `--no-daemon` or `SEPTUM_NO_DAEMON=1`).
