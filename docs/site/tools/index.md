---
title: Tools Overview
description: Overview of Septum's five MCP tools and how to interpret static architecture results.
badge: Reference
---

Septum exposes **five canonical tools** over the Model Context Protocol (MCP):

| Tool                                             | Focus                              | Core Actions & Capabilities                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`septum_map`](/docs/tools/septum-map)           | Architecture Navigation & Policies | Inspect workspace domain topology and graph health (`catalog`), audit architecture patterns and refactoring roadmaps (`audit_architecture`), register domain boundaries (`register`), run incremental AST sync (`sync`), or label uncovered folders (`classify`).                                                                           |
| [`septum_symbol`](/docs/tools/septum-symbol)     | Declaration Lookup & Context       | Locate declarations (`locate`), inspect referenced declarations (`context` with `target_mode: "full" \| "summary"`) or bounded source, read hash-checked slices (`read_slice`), and inspect static consumer hints (`impact`).                                                                                                               |
| [`septum_slice`](/docs/tools/septum-slice)       | Static Entrypoint Chains           | Match HTTP routes, controller actions, jobs, CLI commands, or events against the static entrypoint catalog.                                                                                                                                                                                                                                 |
| [`septum_boundary`](/docs/tools/septum-boundary) | Dependency & Boundary Guard        | Evaluate proposed imports (`scope: "file"`), domain rules (`domain`), full workspace (`all`), working-tree changes (`working_tree` / `changed`), or frozen Git staged snapshots (`staged`), with optional per-call `enforcement: "strict" \| "warn"`. Baseline diffing is available with `all`, `domain`, and `staged`, not `working_tree`. |
| [`septum_app`](/docs/tools/septum-app)           | Interactive Architecture UI        | Open the Septum Architecture MCP App panel (`ui://septum/app.html`) in the side pane or sidebar.                                                                                                                                                                                                                                            |

---

## Typical Engineering Workflow

1. **Orient via `septum_map`:** Inspect domain roots, cross-domain edges, static entrypoints, and sync health before opening individual files.
2. **Locate & Inspect via `septum_symbol`:** Find exact declaration spans (`locate`), select `symbol_ref` if names are ambiguous, and read referenced declarations (`context_mode: "deep"`) or bounded source (`context_mode: "source"` / `read_slice`). Check potential static dependents with `impact`.
3. **Trace Entrypoint Context via `septum_slice`:** Follow static controller, validation, service, persistence, and event hints from a route or job entrypoint.
4. **Verify Boundaries via `septum_boundary`:** Check proposed imports before editing (`scope: "file"`), audit uncommitted work (`scope: "working_tree"`), audit a domain (`scope: "domain"`), or verify staged Git changes (`scope: "staged"`) before committing.

---

## How to Read Septum Results

- **Static Imports vs. Calls:** An import dependency confirms a static import statement, not proof that a specific symbol is invoked at runtime.
- **Partial Call & Impact Sets:** Static caller hints do not capture all dynamic dispatch, reflection, or external consumers.
- **`unknown` and `partial` Are Material:** Missing syncs, skipped files, oversized inputs, or unresolved imports can mark a response `unknown` or `partial`. Always read diagnostics and omitted counts before assuming an approval or empty result means complete safety.
- **Distinct Operation Bounds:** `septum_map` applies item caps, `source` context / `read_slice` apply line limits (`120` default, `200` max), `septum_symbol` deep context enforces `budget_bytes`, and `septum_boundary` supports `max_bytes`.
