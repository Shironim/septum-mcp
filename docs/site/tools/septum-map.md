---
title: septum_map
description: Navigate bounded-context domains, inspect file topology, sync the AST index, and classify non-domain folders.
badge: Map Tool
---

`septum_map` provides an architectural navigation view (`schema: "navigation/v1"`) of registered domains, import policies, and static entrypoints, and supports registering domains, syncing the index, and classifying uncovered folders.

---

## Actions

### 1. Catalog (`action: "catalog"`, default)

Returns a structured map of the codebase without dumping full source bodies:

- **Workspace View (no `domain`, `file_filter`, or `archetype_filter`):** Returns domain roots, file counts, dependency policies, domain-to-domain import edges, static entrypoints (`evidence: "static_catalog"`, `runtime_verified: false`), and `health`. The `files` array is omitted at workspace scope.
- **Scoped View (`domain`, `file_filter`, or `archetype_filter`):** Returns matching indexed files with domain ownership, archetype, symbol count, and lookup anchors, sorted by entrypoint status, degree, and path.
- **Large-Domain Submodule Zoom:** When `detail_level: "compact"` targets a single `domain` with more than `25` files (and no `file_filter`, `archetype_filter`, `dependency_granularity: "file"`, `file_offset`, or `file_limit`), Septum returns a `submodules` summary alongside up to `15` files and up to `30` grouped cross-domain/submodule dependency edges.

| Parameter                    | Behavior                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain`                     | Case-insensitive domain name filter.                                                                                                                                              |
| `file_filter`                | Case-insensitive substring match against indexed paths.                                                                                                                           |
| `archetype_filter`           | Exact archetype filter.                                                                                                                                                           |
| `detail_level`               | `"compact"` (default, max `40` files, or `15` in submodule zoom; max `25` entrypoints) or `"full"` (max `100` files, max `100` entrypoints, expands intra-domain edges).          |
| `dependency_granularity`     | `"summary"` (default domain/submodule edges, capped at `100`) or `"file"` (file-to-file edges with import line numbers, sample statements, and `policy_status`, capped at `200`). |
| `file_offset` / `file_limit` | Paging controls (`file_offset >= 0`, `file_limit` `1–100`).                                                                                                                       |
| `include_evidence`           | Adds up to 20 raw import-evidence records and up to 5 unresolved diagnostics when `file_filter` selects one exact file.                                                           |
| `include_capabilities`       | Includes parser and semantic-adapter capability metadata.                                                                                                                         |
| `include_analysis`           | Opt in to Tarjan SCC `domain_cycles` / `file_cycles` and static-import `orphan_files` analysis (plus `policy_status` on summary edges).                                           |
| `include_risk_signals`       | Opt in to heuristic risk signals (filesystem TOCTOU and partial contract copies) in `action: "audit_architecture"`.                                                               |
| `format`                     | `"text"` (default compact summary) or `"json"` (structured `navigation/v1` payload).                                                                                              |
| `workspace_path`             | Explicit workspace root path in multi-root environments.                                                                                                                          |

### 2. Register (`action: "register"`)

Creates or updates a domain boundary definition in SQLite (`.septum/septum.db`, `policy_owner: "database"`):

```json
{
  "action": "register",
  "name": "orders",
  "root": "src/orders",
  "allowed_dependencies": ["shared"],
  "forbidden_dependencies": ["billing"],
  "ingest_now": true
}
```

- `name` (or `domain`) and `root` are required; `root` must stay inside the workspace and cannot share the same physical directory as another domain (nested domain roots are supported).
- `ingest_now` defaults to `false`; set `true` to trigger index synchronization immediately after registration.

### 3. Sync (`action: "sync"`)

Runs incremental or full AST synchronization on `.septum/septum.db`:

| Parameter        | Default  | Behavior                                                                    |
| ---------------- | -------- | --------------------------------------------------------------------------- |
| `verify_content` | `true`   | Verify file SHA-256 hashes on disk in addition to stat metadata.            |
| `rebuild`        | `false`  | Force full AST re-parse across indexed files.                               |
| `prune_empty`    | `false`  | Remove domains with `0` indexed files and clean dangling policy references. |
| `format`         | `"text"` | `"text"` or `"json"` output.                                                |
| `workspace_path` | —        | Explicit workspace root path.                                               |

### 4. Classify (`action: "classify"`)

Assigns or removes a confirmed purpose label for an uncovered non-domain folder stored in SQLite settings (`folder_labels`):

| Parameter                   | Behavior                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `folder_path`               | Workspace-relative folder path to label (e.g. `"scripts"`, `"fixtures"`).                                                                              |
| `label`                     | Purpose label (`1–64` chars matching `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`, e.g. `"tooling"`, `"auxiliary"`, `"fixtures"`, `"non_domain"`, `"ignored"`). |
| `note`                      | Optional short explanation (up to `240` chars).                                                                                                        |
| `remove`                    | Set `true` to delete a previously confirmed folder label.                                                                                              |
| `format` / `workspace_path` | Output format (`"text"` \| `"json"`) and optional workspace root path.                                                                                 |

### 5. Audit Architecture (`action: "audit_architecture"`)

Evaluates architectural quality and returns a pattern classification, score, and phased refactoring roadmap:

- Audits cross-module dependency boundaries, intra-domain `layer_policy` rules, Go/TS Dependency Inversion (interface vs. concrete bindings), cohesion/LCOM4, SDP/SAP stability, transitive blast radius, cross-cutting `concern_rules` drift, unused manifest dependencies, and repeated heavy calls.
- Pass `include_risk_signals: true` to opt into heuristic filesystem TOCTOU and partial object-copy detection.
- Pass `domain` to scope the audit, and `format` (`"text"` | `"json"`) or `workspace_path` as needed.

---

## Health Diagnostics & Automatic Discovery

- **Index `health` Fields:** Every `catalog` response reports `health.index`, `health.sync_needed`, `health.coverage` (`"complete"` \| `"partial"`), `health.unresolved_imports`, `health.incomplete_imports`, `health.unsupported_files`, `health.skipped_files`, and `health.reasons`, plus `health.unclassified_folders` and `health.classified_folders` at workspace scope when uncovered folders exist.
- **Automatic Topology Discovery:** During `septum init`, Septum inspects project manifests and directory layouts heuristically to propose initial domains across monorepos (`apps/`, `packages/`, `modules/`, `libs/`), modular layouts (`app/Domain`, `src/domains`, `src/modules`, `features/`), layered layouts, and Go layouts (`pkg`, `internal/*`, `cmd/*`).
- **Uninitialized Workspaces:** An uninitialized workspace returns `status: "NOT_INDEXED"` with suggested registration actions rather than a domain catalog.
