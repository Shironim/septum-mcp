# septum_boundary and CLI checks

Boundary analysis applies configured domain rules to statically resolved imports and detects selected domain/file cycles. Approval concerns the analyzed static scope; it does not certify runtime behavior or complete language resolution.

## Rules actually implemented

| Rule | Trigger |
| --- | --- |
| `forbidden_dependency` | Resolved target domain occurs in the source domain's forbidden list (evaluated via shared `policy.ts` SSOT) |
| `disallowed_dependency` | In strict mode, a cross-domain target is absent from the source domain's allowed list (evaluated via shared `policy.ts` SSOT) |
| `circular_dependency` | Iterative Tarjan SCC (`findStronglyConnectedComponents`) finds a multi-node cycle in the constructed domain or file import graph |
| `unmapped_domain` | A proposal source has no registered domain, or a strict check resolves an internal file outside all registered roots |

Forbidden checks apply in both warn and strict modes through `evaluateDomainEdgePolicy` in [policy.ts](../../src/core/boundary/policy.ts). Same-domain imports do not require allowlist membership. Cycle analysis uses iterative $O(V + E)$ Tarjan SCC and `findRepresentativeCycleInScc(scc, adj, preferredStart)` from [graph-analysis.ts](../../src/core/resolver/graph-analysis.ts) to avoid stack overflows on deep graphs; when a strongly connected component contains extra members beyond the representative closed loop (`scc.length > cycleNodes.length`), the full SCC membership is reported in the diagnostic. Cycle construction excludes recognized type-only imports (`isTypeOnlyImport`), and domain-cycle construction excludes the virtual `root` aggregator. Staged audits skip duplicate domain resolution by passing precomputed `ImportResolution` objects and enabling `ModuleResolver` `{ batchCache: true }`. Workspace-contained static asset imports (`status: "asset"`) are accounted as resolved via `isAccountedResolutionStatus` and do not inflate `unresolved` warnings. These are graph checks over available resolved evidence, not a proof of all runtime cycles.

**Unmapped targets:** In `strict` mode, if a mapped source imports a real internal workspace file that resolves outside all declared domain roots, the evaluator reports `unmapped_domain` (`target_domain: "unmapped"`). In `warn` mode, unmapped targets are not rejected directly (though incomplete-resolution guards can still return `unknown`).

Domain policies match domain names, not directory categories.

Boundary decisions use the [language resolver](import-resolution.md), not the extractor's `is_external` flag alone. The new Rust/Ruby/Java/C# paths can resolve supported local targets; missing classpaths, dynamic configuration and conditional imports still yield incomplete evidence. A repository with no relevant imports can be approved even when some language constructs are unsupported.

## MCP scopes

```json
{"scope":"file","file_path":"src/orders/service.ts","proposed_imports":["../billing/service"]}
```

File scope evaluates supplied candidate imports and simulated cycles using available indexed relationships. It reuses a single precomputed `ImportEvidence` snapshot across incomplete-evidence checks, `BoundaryEvaluator.evaluate` and `getFileInboundImpact`, and computes full-graph baseline cycles only when a candidate cycle is detected on the target file. `file_paths` supports multiple sources. Use either `file_path` or `file_paths`, not both.

The response records proposal scope and `existing_imports_checked: false` where supplied. Omitting imports or supplying an empty list does not audit the existing file. Proposal success must not be interpreted as an existing-file clean bill. Freshness/incomplete-evidence guards can also surface known existing violations before proposal evaluation.

```json
{"scope":"all"}
```

All scope audits the indexed dependency graph. `{"scope":"domain","domain":"orders"}` narrows analysis to a registered domain. Unknown domain names are rejected. Without explicit scope, a file target selects file scope, a domain selects domain scope, otherwise the default is all.

When the loaded configuration declares no domains, MCP boundary checks use the indexed domain policies and retain the loaded settings. A workspace-wide audit with zero available domain policies returns `unknown`. A domain audit with no indexed files also returns `unknown` when the audit finds no known violations.

```json
{"scope":"staged"}
```

Staged scope freezes the Git index using `git write-tree`. When no interpretation inputs (`tsconfig.json`, `package.json`, `go.mod`, etc.) are staged and the workspace index is current (`sync_state: "complete"` with matching `parser_revision`), the auditor runs an incremental fast path: it materializes bytes via `git cat-file --batch` only for staged (`ACMR`), resolution-input, unindexed and unstaged-modified (`git diff-files`) files, creates empty placeholder files in the snapshot tree for unchanged indexed files so path resolution stays intact, and reuses indexed dependencies from SQLite. When an interpretation input is staged or the index is not current, it materializes and parses the full source snapshot. Unstaged source does not replace staged bytes.

Staged analysis rejects snapshots containing symlinks or submodules. Snapshot entry-count, source-size and total-source-byte limits apply. Non-source binary entries are inventoried without materializing their contents or applying the source-size cap. Unmapped source files are skipped by the staged source loop; staged approval does not establish domain ownership for every file.

```json
{"scope":"working_tree"}
```

Working-tree scope (also accepted as alias `"changed"`) audits uncommitted staged, unstaged, and untracked changes in the current workspace against configured domain rules (supporting `snapshot: "diff"` against a saved baseline).

## Completeness and statuses

The MCP handler requires completed workspace synchronization:

| Status | Meaning |
| --- | --- |
| `approved` | No violations were found in the evaluated static scope |
| `rejected` | One or more policy or cycle violations were detected (even if resolution elsewhere is incomplete) |
| `unknown` | Analysis could not complete reliably (missing/running/error sync, relevant skipped files, or unsupported sources) |

- **Incomplete evidence:** Stale sources and unresolved import relationships emit diagnostics with up to ten examples, returned/omitted counts, reason counts, and a recovery hint. Missing target indexing (`target_not_fully_indexed`) also surfaces `unclassified_folders` and single-action `next` hints (`septum_map(action='register')` / `septum classify <path> <label>`), which `septum check --json` forwards when `status` is `unknown`. Conditional resolution, unsupported/ambiguous resolution, and stale evidence remain uncertainty (`unknown` is not approval).
- **Response fields:** Normal results include `status`, `scope`, `enforcement_mode`, `total_violations` and `violations`. File batches also include per-file `results`. Domain and workspace (`scope: "all"`) audits include `total_domains_checked`, and workspace (`scope: "all"`) audits include `uncovered_files_count` when unclassified workspace files exist outside registered domains (see `septum_map` `health` for full `unclassified_folders` and `classified_folders` lists). A domain filter selects violations touching that domain. Staged results report the staged file count in `total_checked`.
- **Early results and errors:** An incomplete check may return a shorter payload with sync state, skipped files, unsupported files, or resolution diagnostics. Validation and operational failures can return MCP errors. Read `status` before using counts or scope-specific fields.

## Baseline / Snapshot Policy Diff

For legacy repositories with pre-existing boundary violations or circular dependencies, `septum_boundary` supports persistent SQLite snapshots (`snapshot: "save" | "diff" | "clear"`) and CLI flags (`--save-baseline`, `--baseline`, `--clear-baseline`):

- **`snapshot: "save"` (`septum check --save-baseline`):** Evaluates `scope: "all"` or `"domain"` and records current violations/warnings using line-shift-resilient fingerprints. If workspace import evidence is incomplete (e.g., unresolved imports), saving fails with `status: "unknown"` unless `force_baseline: true` (`--force`) is supplied, which saves known evaluated violations as a partial baseline (`is_partial: true`).
- **`snapshot: "diff"` (`septum check --baseline`):** Compares current violations/warnings (in `"all"`, `"domain"`, or `"staged"` scope) against the saved baseline, returning `new_violations`, `baseline_violations` (advisory tech debt), and `resolved_violations` (`"all"` and `"domain"`). Only `new_violations` trigger `rejected` (and exit code `1` under `--strict` / `enforcement: "strict"`).
- **`snapshot: "clear"` (`septum check --clear-baseline`):** Deletes the saved snapshot for the selected scope.

## CLI behavior differs from MCP

`septum check` loads policy, synchronizes with content verification, and audits the workspace (`--staged` uses the frozen-index auditor; `--domain <name>` filters to one registered domain; `--strict` overrides enforcement for that invocation; `--save-baseline` / `--baseline` / `--clear-baseline` manage and diff baseline snapshots; `--force` permits saving a partial baseline despite incomplete resolution; `--json` selects structured reporting). Default enforcement is `warn`.

Enforcement differs by entry point:

| Entry point | `warn` mode | `strict` mode |
| --- | --- | --- |
| CLI (`septum check`) | Advisory (exit code `0`); `not_indexed` when no domains | Failing (exit code `1`); fails on violations, unknown resolution, and `not_indexed` |
| MCP (`septum_boundary`) | Reports detected violations as `rejected` | Reports detected violations as `rejected` |
| Pre-write hook (`septum hook pre-write`) | Denies detected forbidden violations | Denies detected forbidden violations |

Unsupported/skipped source or operational errors can also fail `septum check`. "Warn" does not mean identical behavior across all entry points.

## Implementation and regression evidence

- [Edge policy SSOT](../../src/core/boundary/policy.ts), [Rule evaluator](../../src/core/boundary/evaluator.ts), [Snapshot diff & fingerprinting](../../src/core/boundary/snapshot.ts), [audit core](../../src/core/boundary/audit.ts), [MCP boundary handler](../../src/mcp/tools/boundary.ts), [compact text formatter](../../src/mcp/formatters/compact-text.ts)
- [Frozen-index audit](../../src/core/boundary/staged-auditor.ts), [Tarjan SCC graph analysis](../../src/core/resolver/graph-analysis.ts), [CLI check](../../src/cli/commands/check.ts)
- [Input validation](../../src/mcp/schemas/boundary.ts)
- [Evaluator tests](../../tests/unit/boundary-evaluator.test.ts), [Snapshot diff tests](../../tests/unit/boundary-snapshot-diff.test.ts), [Tarjan SCC & strategy tests](../../tests/unit/roadmap34-refactor.test.ts), [complexity guardrails](../../tests/complexity-guardrails.test.ts), [audit hardening regressions](../../tests/unit/audit-hardening-regressions.test.ts), [prepublish packaging contracts](../../tests/unit/prepublish-packaging-contracts.test.ts), [resolution consumers](../../tests/unit/resolution-consumers.test.ts), [staged contracts](../../tests/unit/refactor-contracts.test.ts), [output curation](../../tests/unit/output-curation.test.ts)


Workspace and domain audits reuse one set of indexed dependencies, import resolutions, and source freshness observations for their verdict and diagnostics. Freshness checks also cover in-scope indexed files without imports. This evidence is collected for each audit and reflects the files observed during that collection.

## Freshness recovery

When an MCP working-tree boundary audit detects stale source, Septum releases the analysis queue, requests one shared workspace reconciliation, and evaluates the audit once more. This applies to the boundary tool and the `septum://boundaries` resource. Failed recovery or remaining stale evidence leaves the audit inconclusive unless known violations support rejection. Staged audits continue to use Git index contents.

## Output format and response budget

`format` defaults to `"text"` (compact markdown summary of verdict, violations, circular dependencies and impact); pass `format: "json"` for the structured JSON payload. Pass `max_bytes` from 512 to 2,097,152 to bound the UTF-8 byte size of the serialized MCP tool result (using compact JSON when `format: "json"`). If the full result exceeds the budget, it returns `BUDGET_RESPONSE_TOO_LARGE` with the required byte count so the caller can increase the budget or narrow the scope.
