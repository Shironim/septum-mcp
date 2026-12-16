---
title: septum_symbol
description: Locate symbols across languages, inspect deep references or bounded source slices, and check static consumer hints.
badge: AST Tool
---

`septum_symbol` handles symbol discovery, bounded declaration and slice reading, and static impact exploration across indexed source files.

---

## Common Options

- `format`: `"text"` (default compact summary) or `"json"` (structured payload).
- `workspace_path`: Explicit workspace root path for multi-root environments.

---

## Actions

### 1. Locate (`action: "locate"`, default)

Searches indexed declarations by name, container/member syntax (`Class::method`, `obj->method`, `module.fn`), or supported PHP/Python error traces:

```json
{
  "action": "locate",
  "query": "OrderController::store",
  "limit": 10
}
```

- Returns `items[]` (`name`, `kind`, `file_path`, `start_line`, `end_line`, `match_type`: `"exact" | "candidate" | "suggestion"`, and `symbol_ref` when available), `exact_symbol`, `sibling_methods`, and a hash-bound `symbol_ref`.
- `limit` bounds returned candidates/suggestions (default `10`).
- When multiple declarations match, returns `status: "ambiguous"` with `candidates` and `items[]` so you can pass `symbol_ref` or `file_path`.
- Passing an empty query (or `"*"`) with `file_path` lists indexed declarations inside that file.
- Symbols spanning more than 300 lines carry a `complexity_smell` flag (a line-count signal, not control-flow complexity).

### 2. Context (`action: "context"` or alias `"inspect"`)

Retrieves declaration source and supporting context using one of two engines:

| Selection Condition                                                                                                               | Engine                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context_mode: "deep"` on `.ts`/`.tsx`/`.mts`/`.cts`, or automatic on `/\.(?:ts\|mts\|cts\|tsx)$/` without bounded source options | **Deep TypeScript Context** (`referenced-typescript-declarations/v4`) — selects target and supporting local/imported declarations and type contracts up to `max_depth` import edges (default `2`, range `1–4`) within `budget_bytes`. See [Deep & Source Context](/docs/contracts/symbol-context-contract). |
| `context_mode: "deep"` on non-TS extensions                                                                                       | **Universal Deep Context** (`referenced-universal-declarations/v1`) — returns target implementation, target-line import relationships, and direct outbound symbol dependencies within `budget_bytes` (default `65,536` bytes, up to `32` items).                                                            |
| `context_mode: "source"`, automatic on non-TS extension, or `include_source` / `source_start_line` / `source_line_limit` supplied | **Bounded Source Inspection** — reads up to `120` lines by default (capped at `200` lines) inside the declaration, verifying the current disk hash against the index (`source_slice.status`).                                                                                                               |

_(Note: `context_mode: "deep"` rejects `include_source`, `source_start_line`, and `source_line_limit`; bounded source mode rejects `continuation` and `budget_bytes`/`max_depth` when paired with bounded source options. Pass `target_mode: "summary"` to emit only the target's signature at hop 0 so hop-1 callees fit on page 1. When `semantic_depth: 2` or short slices <= 15 lines are inspected in source mode, Septum may attempt heuristic 1-hop delegation expansion—treat delegated snippets as static hints rather than verified runtime callees.)_

### 3. Read Slice (`action: "read_slice"`)

Reads a bounded line range directly from a file or `symbol_ref` with optional SHA-256 freshness validation:

```json
{
  "action": "read_slice",
  "file_path": "src/orders/service.ts",
  "start_line": 1,
  "end_line": 80,
  "expected_content_hash": "<sha256>"
}
```

- Requires `symbol_ref` or `file_path`. Accepts `start_line` / `end_line` (or `source_start_line` / `source_end_line`, bounded by `source_line_limit` default `120`, max `200`).
- Verifies workspace containment and compares the disk file SHA-256 hash against `symbol_ref.indexed_content_hash`, `expected_content_hash`, or the indexed hash. If the file changed on disk, returns `status: "stale_source"` (`code: "STALE_SOURCE"`) and recommends `septum_map(action: 'sync')`.

### 4. Impact (`action: "impact"`)

Inspects static dependency hints for a declaration:

```json
{
  "action": "impact",
  "query": "cancelOrder",
  "file_path": "src/orders/service.ts"
}
```

- Separates **`import_dependents`**, **`runtime_imports`**, **`type_only_imports`**, **`call_sites`** (import-bound TypeScript/JavaScript calls, instantiations, heritage, JSX), **`related_tests`** (heuristic matching test files, up to 15), and legacy **`inbound_callers`**, plus `resolution_warnings`.
- Always marks `coverage: "partial"` and `inbound_callers_complete: false`, with `impact_summary.risk_level` using lowercase `"low" | "medium" | "high" | "unknown"`.

---

## Freshness & Static Boundaries

- **Stale References Rejected:** If a file on disk has changed since indexing, `symbol_ref` lookups, `read_slice`, and disk hash checks flag `stale_reference` / `stale_source` (`STALE_SOURCE`) and recommend `septum sync` or `septum_map(action: 'sync')`.
- **Selected-Source Freshness ≠ Full Closure:** A `current` file check verifies the selected file, not every transitive consumer across the workspace.
- **Static Discovery Is Not Runtime Proof:** `impact` does not capture dynamic dispatch, reflection, or unindexed callers.
