---
title: Deep & Source Context
description: How septum_symbol delivers bounded source slices, TypeScript reference context, and universal deep context with freshness and byte budgets.
badge: Contract
---

`septum_symbol` uses complementary context policies depending on the requested `action` (`context` vs. `read_slice`), target language, and supplied options.

---

## 1. Deep TypeScript Context (`referenced-typescript-declarations/v4`)

Applied automatically for `.ts`, `.mts`, `.cts`, and `.tsx` declarations (`/\.(?:ts|mts|cts|tsx)$/`) when bounded source options are not supplied, or explicitly via `context_mode: "deep"`.

### How It Works

- Creates an isolated in-memory TypeScript program (`noLib: true`, `noResolve: true`) informed by indexed import relationships rather than loading the entire workspace dependency graph.
- Selects the target declaration followed by supporting local and imported declarations/type contracts up to **`max_depth`** import edges (default `2`, accepted range `1–4`).
- For type-only supporting classes, projects public instance signatures while omitting constructor bodies, private/protected/static members, and initializers.
- Supports limited static pruning for known literal call arguments (`selection` items).

### Bounds & Output Items

- **Byte Budget (`budget_bytes`):** Default `16,384` bytes (accepted range `2,048–2,097,152` bytes), measured over the serialized content response envelope (not an LLM token count).
- **Selection Caps:** Maximum `256` items, `64` bound files, and `8 MiB` selected source reads.
- **Item Kinds:** `source` (with 1-based inclusive spans and UTF-16 fragment offsets), `type_contract`, `relationship`, `selection`, and `diagnostic`.
- **Continuation:** Large outputs paginate via `continuation` cursors bound to query and snapshot identity. Pagination does not recover declarations omitted due to capacity limits (`omitted_by_capacity`).

> **Scope Note:** Deep context explicitly returns `task_sufficiency: "unknown"`. `"complete"` means complete relative to the bounded `max_depth` policy—not certified sufficient for every business requirement or edit.

---

## 2. Universal Deep Context (`referenced-universal-declarations/v1`)

Applied when `context_mode: "deep"` is explicitly requested for non-TypeScript declarations (`.php`, `.py`, `.go`, `.rs`, `.java`, `.cs`, `.rb`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.vue`, `.astro`, `.svelte`).

- Verifies the target file's SHA-256 hash against the SQLite index before reading.
- Returns the target declaration (`depth: 0`), target-line `relationship` edges, and up to `32` items including direct outbound symbol dependencies (`depth: 1`) when `max_depth > 0`, paginated within `budget_bytes` (default `65,536` bytes).

---

## 3. Bounded Source Inspection & Direct Slices (`context_mode: "source"` & `read_slice`)

- **`context` (`context_mode: "source"`):** Applied explicitly via `context_mode: "source"`, when `include_source` / `source_start_line` / `source_line_limit` are provided, or automatically for non-TypeScript targets when `context_mode` is omitted. Reads lines inside the indexed declaration (`source_line_limit` defaults to `120`, max `200`) and verifies the current disk hash against the index (`source_slice.status`: `current`, `stale`, `invalid_range`, `unavailable`, `out_of_scope`, `ambiguous`). Setting `include_source: false` returns declaration metadata and injected/outbound hints without source text.
- **`read_slice` (`action: "read_slice"`):** Reads a bounded line range (`start_line`..`end_line` or `source_start_line`..`source_end_line`, capped by `source_line_limit` default `120`, max `200`) by `symbol_ref` or `file_path`. Validates `symbol_ref.indexed_content_hash` or `expected_content_hash` against disk and returns `status: "stale_source"` (`code: "STALE_SOURCE"`) if the file has changed.
- Truncated slices supply `next_start_line` so agents can read subsequent sections cleanly.
