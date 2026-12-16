---
title: septum_boundary
description: Evaluate proposed file imports, domain dependencies, working-tree and Git staged changes, and baseline snapshots.
badge: Guard Tool
---

`septum_boundary` evaluates statically resolved import statements against configured domain rules, checks for dependency cycles across files and bounded contexts, and supports baseline snapshot diffing.

---

## Implemented Boundary Rules

| Rule                    | Trigger                                                                                                                                                                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `forbidden_dependency`  | A resolved cross-domain target appears in the source domain's `forbidden_dependencies` list (enforced in both `warn` and `strict` modes).                                                                                                                                                        |
| `disallowed_dependency` | In `strict` mode, a cross-domain import target is absent from the source domain's `allowed_dependencies` list. (In `warn` mode, this emits an advisory warning rather than a blocking violation.)                                                                                                |
| `circular_dependency`   | Tarjan SCC graph search detects a cycle in the resolved domain or file import graph (excluding recognized type-only imports).                                                                                                                                                                    |
| `unmapped_domain`       | Triggered when: (1) a supplied source file in `scope: "file"` belongs to no registered domain root (`target_domain: "unknown"`), or (2) in `strict` mode, a mapped source file imports an internal workspace file that resolves outside all declared domain roots (`target_domain: "unmapped"`). |

_(Note: Same-domain imports do not require allowlist membership.)_

---

## MCP Scopes & Parameters

In the MCP tool schema, `scope` declares `default: "file"`, while Zod input normalization infers the effective scope automatically when `scope` is omitted (`staged: true` → `"staged"`, `file_path`/`file_paths` → `"file"`, `domain` → `"domain"`, otherwise `"all"`).

| Scope                                | Example Input                                                                                         | Behavior                                                                                                                                                                                   |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `file`                               | `{"scope": "file", "file_path": "src/orders/service.ts", "proposed_imports": ["../billing/service"]}` | Evaluates supplied `proposed_imports` (or batch `file_paths`) against policy and checks simulated cycles. Does not audit existing unmentioned imports in the file.                         |
| `domain`                             | `{"scope": "domain", "domain": "orders"}`                                                             | Audits indexed dependencies involving a registered domain.                                                                                                                                 |
| `all`                                | `{"scope": "all"}`                                                                                    | Audits the indexed workspace dependency graph for policy violations and cycles.                                                                                                            |
| `working_tree` _(alias `"changed"`)_ | `{"scope": "working_tree"}`                                                                           | Audits uncommitted staged, unstaged, and untracked changes in the working tree. Does not accept `snapshot`.                                                                                |
| `staged`                             | `{"scope": "staged"}` _(or `staged: true`)_                                                           | Freezes the Git index using `git write-tree`, materializes staged source and interpretation manifests (ignoring unstaged edits), and audits the snapshot. Rejects symlinks and submodules. |

### Additional Parameters

| Parameter        | Behavior                                                                                                                                                                                                                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `severity`       | `"all"` (default, includes violations and `warn`-mode unlisted dependency warnings) or `"violations_only"` (suppresses warning lists while keeping `total_warnings`).                                                                                                                                                                                 |
| `enforcement`    | Optional per-call enforcement override: `"strict"` rejects any unlisted cross-domain or unmapped internal dependencies; `"warn"` only rejects explicit `forbidden_dependencies` and cycles. Defaults to project config.                                                                                                                               |
| `snapshot`       | Baseline snapshot policy diff: `"save"` stores current violations/warnings in `boundary_snapshots` (`scope: "all" \| "domain"`), `"diff"` reports only new violations vs. baseline while keeping pre-existing ones as advisory tech debt (`scope: "all" \| "domain" \| "staged"`), `"clear"` deletes the saved snapshot (`scope: "all" \| "domain"`). |
| `force_baseline` | Boolean (default `false`). Valid with `snapshot: "save"` to store known evaluated violations/warnings as a partial baseline despite incomplete import resolution.                                                                                                                                                                                     |
| `staged`         | Convenience boolean equivalent to `scope: "staged"`.                                                                                                                                                                                                                                                                                                  |
| `max_bytes`      | Optional UTF-8 byte cap (`512–2,097,152`) on the serialized `septum_boundary` result. Returns `status: "unknown"` with `code: "BUDGET_RESPONSE_TOO_LARGE"` if exceeded.                                                                                                                                                                               |
| `format`         | `"text"` (default compact summary) or `"json"` (structured payload).                                                                                                                                                                                                                                                                                  |
| `workspace_path` | Explicit workspace root path in multi-root environments.                                                                                                                                                                                                                                                                                              |

---

## Statuses, CLI Differences & Known Limitations

### Status Semantics

- **`approved`:** No policy violations or cycles were detected within the evaluated static scope and checks.
- **`rejected`:** One or more dependency violations or cycles were detected.
- **`unknown`:** Missing/errored workspace sync, skipped files, incomplete import resolution, missing baseline snapshot, or `BUDGET_RESPONSE_TOO_LARGE` prevented a conclusive boundary check. **`unknown` is not approval.**

### MCP vs. CLI Enforcement

- **MCP (`septum_boundary`)** reports detected violations as `rejected` even when the workspace configuration uses `warn` mode (and separates `warnings` for unlisted dependencies in `warn` mode).
- **CLI (`septum check`)** respects effective enforcement: in `warn` mode violations report with exit code `0`, while `--strict` (or `strict` config) exits with code `1`. Supports `--staged`, `--baseline`, `--save-baseline`, `--clear-baseline`, `--force`, and `--json`.

### Known Static Limitations

- **Unmapped Targets in `warn` Mode:** In `warn` mode, importing an internal workspace file outside all registered domains does not trigger `unmapped_domain`; enable `enforcement: "strict"` to reject unmapped internal targets.
- **Incomplete Language Resolution:** Conditional imports, dynamic expressions, missing Java classpaths, and C#/Rust conditional compilation can leave relationships incomplete (`unknown`).
- **Not Runtime Proof:** Passing a static boundary check confirms import-rule hygiene over the analyzed scope, not runtime correctness or application safety.
