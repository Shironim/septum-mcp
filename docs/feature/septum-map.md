# septum_map

Public actions are `catalog` (default), `register`, `sync` and `classify`.

## Catalog

`action: "catalog"` is the default. The response uses `schema: "navigation/v1"` and provides navigation rather than source bodies or per-file declaration inventories.

```json
{"action":"catalog","workspace_path":"/path/to/project"}
```

With no domain, file or archetype filter, the workspace view returns domain roots (including `root_exists` and lifecycle `status`: `active`, `empty`, or `missing_root`), file counts, dependency policies, `workspace_revision` and domain-to-domain import edges. Its `files` array is empty unless `dependency_granularity: "file"` or filters are supplied. Static entrypoints have `evidence: "static_catalog"` and `runtime_verified: false`.

```json
{"action":"catalog","domain":"orders","file_filter":"service","detail_level":"full"}
```

A scoped view returns indexed file records with path, domain, archetype, symbol count and an anchor for subsequent symbol lookup. Domain matching is case-insensitive. `file_filter` is a case-insensitive path substring; `archetype_filter` is an exact archetype match.

Files are sorted by static entrypoint membership, connection degree and path. Scoped dependencies use file paths, pre-filter candidate edges via `getScopedImportRelationships` before running `ImportResolver`, and can include incoming/outgoing edges to neighboring domains. A compact domain view without file/archetype filters omits intra-domain edges; full detail or narrower filters can expose them. When `dependency_granularity: "file"` is passed, each file edge attaches `policy_status` (`allowed`, `forbidden`, `unconfigured`, or `self`) and an optional `violation_reason` evaluated through [edge policy evaluation](../../src/core/boundary/policy.ts). Default workspace-summary and submodule edges omit `policy_status` to keep compact navigation small, whereas passing `include_analysis: true` attaches `is_cross_domain`, `policy_status`, `violation_reason?`, and `violation_count` to summary and submodule edges as well.

| Input | Behavior |
| --- | --- |
| `detail_level` | `compact` by default (uses hierarchical `submodules` zoom-in for domains with >25 files); `full` expands navigation coverage |
| `dependency_granularity` | `summary` (default) aggregates domain edges; `file` returns file-to-file edges enriched with `policy_status` |
| `format` | `text` by default (token-efficient compact markdown summary); `json` returns the structured `navigation/v1` payload |
| `file_limit` | 1–100; default 40 compact (15 preview files when `submodules` zoom-in is active) or 100 full |
| `file_offset` | Nonnegative offset into sorted matching files |
| `include_evidence` | Requires a file filter matching exactly one indexed file |
| `include_capabilities` | Adds parser and semantic-adapter capability metadata |
| `include_analysis` | Opt-in static graph health report: `domain_cycles` and `file_cycles` via iterative Tarjan SCC, `orphan_files` (static-import only), plus `policy_status`/`violation_count` on summary and submodule dependency edges |

For large domains (>25 files) queried in `compact` mode without `file_filter`, `archetype_filter`, or explicit pagination, `septum_map` returns a `submodules` array grouped by first-level subdirectories under the domain root (each with `path`, `name`, `file_count`, and up to 3 `top_anchors`), caps preview `files` at 15, aggregates cross-domain `dependencies` by submodule/domain (up to 30 groups instead of raw file-to-file edges), and suggests a `file_filter` zoom-in in `next`. Built-in archetype detection also classifies non-MVC structural modules (`config`, `parser`, `resolver`, `pipeline`, `server`).

Dependency edges are capped at 100 (or 30 during submodule zoom-in) and entrypoints at 20. `pagination.next_file_offset` appears when more matching files remain. Keep filters unchanged when paging. `accounting` records returned/omitted items; edge omissions can include scope filtering as well as caps. These are item bounds, not a serialized byte budget.

Evidence mode adds up to 20 raw import relationships originating in the selected file, evidence accounting and up to five unresolved examples. It does not turn imports into calls.

`health` includes sync state, slice-dirty status, unresolved relationship counts (excluding static `asset` imports), unsupported/skipped counts, coverage accounting (`unclassified_file_count`, `unclassified_folders`, `classified_folders`) and bounded reasons. Confirmed folder labels remove those folders from `unclassified_folders` without hiding them from inventory. Unknown domains return `not_found` and available-domain suggestions. An uninitialized workspace is handled by the server's unindexed diagnostic path.

## Synchronization and Folder Classification

```json
{"action":"sync","verify_content":true,"prune_empty":false}
```

`action: "sync"` runs workspace synchronization (`verify_content`, `rebuild`, `prune_empty`) and returns `workspace_revision`, `index_status` and `ingestion_metrics`. Passing `prune_empty: true` removes empty registered domains (whose `status` is `empty`) and cleans dangling references from remaining domain allowlists/forbidlists, reporting removed names in `pruned_domains`.

```json
{"action":"classify","folder_path":"scripts","label":"tooling","note":"Build and release automation"}
```

`action: "classify"` persists or removes (`remove: true`) a user-confirmed label in SQLite (`settings.folder_labels`) for a non-domain folder reported under `unclassified_folders` (default excludes `test/**`, `__tests__/**`, `e2e/**`, `playwright/**`). Labeling does not create a domain or mutate existing domain policies.

## Registration

```json
{
  "action":"register",
  "name":"orders",
  "root":"src/orders",
  "allowed_dependencies":["shared"],
  "forbidden_dependencies":["billing"],
  "ingest_now":true
}
```

Name/domain and root are required. Roots must be contained in the workspace. Different names cannot own the same physical root; nested roots are supported. Registration retains omitted policy arrays/maps; explicit empty arrays/maps clear them.

Registration stores policy in SQLite and reports `policy_owner: "database"`. See [workspace lifecycle](workspace-lifecycle.md#upgrade-from-file-based-configuration) for upgrade behavior.

`ingest_now` defaults to false. A successful registration alone does not certify source-index freshness. With ingestion enabled, synchronization follows registration; an ingestion failure need not undo the already recorded policy.

## Automatic topology discovery

Discovery uses filesystem layout and project manifests to infer language, framework, project type, architecture and initial domains. It is a heuristic configuration generator.

- Monorepos inspect `apps`, `packages`, `modules` and `libs`. Duplicate package names receive disambiguating names. Apps allow package domains; non-app domains forbid app domains.
- Modular layouts include variants of `app/Domain`, `src/domains`, `src/modules` and `features`. Generated dependencies include shared/common/root names in the applicable branch.
- Layered layouts generate domains from detected source layers (`src`, `app`, `lib`). For both modular and layered layouts, active sibling code directories at the project root (`shared`, `common`, `server`, `backend`, `api`, `lib`) are also discovered when present, with `shared`/`common` added to `allowed_dependencies` of sibling domains.
- Go layouts can generate `pkg`, one domain per `internal/<subdir>`, and `cmd-<subdir>` entrypoint domains, with `allowed_dependencies` and `forbidden_dependencies` referencing those generated domain names. Without source-bearing subdirectories, direct `internal` or `cmd` domains can be used. Discovery does not certify Go visibility or external consumers.

## Implementation and regression evidence

- [Navigation builder](../../src/core/discovery/navigation.ts), [graph health analysis](../../src/core/resolver/graph-analysis.ts), [edge policy SSOT](../../src/core/boundary/policy.ts)
- [Folder classification](../../src/core/config/folder-classification.ts), [map tool handler](../../src/mcp/tools/map.ts), [compact text formatter](../../src/mcp/formatters/compact-text.ts)
- [Domain registration](../../src/core/config/domain-registration.ts), [policy file writes](../../src/core/config/loader.ts)
- [Topology discovery](../../src/core/discovery/topology-detector.ts)
- [audit hardening regressions](../../tests/unit/audit-hardening-regressions.test.ts), [prepublish packaging contracts](../../tests/unit/prepublish-packaging-contracts.test.ts), [navigation/output regressions](../../tests/unit/refactor-contracts.test.ts), [output curation](../../tests/unit/output-curation.test.ts), [policy ownership](../../tests/unit/policy-ownership.test.ts), [domain ownership](../../tests/integration/domain-ownership.py)

These paths describe source and test ownership; a linked test file is not a claim that every discovery layout or live installation was exercised.
