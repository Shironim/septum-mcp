export const SEPTUM_MAP_SKILL_TEMPLATE = `---
name: use-septum
description: >-
  Use when navigating backend or supported TS/JS framework codebases, locating declarations, inspecting consumers/imports, tracing static entrypoints, or checking domain boundaries with Septum MCP. Inspect coverage and freshness before planning edits.
---

# use-septum

Septum indexes selected declarations, imports, domain ownership, and static entrypoints. It returns static evidence and diagnostics—it does not run the app or provide a complete runtime caller graph.

## Select the tool

Analysis tools default to \`format: "text"\`; pass \`format: "json"\` when structured output is needed.

| Need | Tool & action | Key signals |
| --- | --- | --- |
| Navigate workspace/domains/files | \`septum_map\` (\`catalog\`, \`verbosity: "compact"\`) | \`submodules\` (>25 files), \`dependencies\`, \`entrypoints\`, \`health\`, \`next\` |
| Audit architecture & roadmap | \`septum_map\` (\`audit_architecture\`, \`include_risk_signals?\`) | Pattern score, \`layer_policy\`, DIP compliance, cohesion/stability, refactoring phases |
| Register domain, sync, or label folder | \`septum_map\` (\`register\` / \`sync\` / \`classify\`) | Recorded policy, \`policy_owner\`, folder label, sync result |
| Locate a declaration | \`septum_symbol\` (\`locate\`) | Coordinates, \`symbol_ref\`, ranked suggestions, freshness |
| Follow TS references & contracts | \`septum_symbol\` (\`context\`, deep, \`target_mode?\`) | Hop-ordered (\`0 → 1 → 2\`) source/contracts, diagnostics, \`continuation\` |
| Read bounded source or signature | \`septum_symbol\` (\`context\` source / \`read_slice\`) | Source/signature slice, \`STALE_SOURCE\`, \`next_start_line\` |
| Inspect potential consumers | \`septum_symbol\` (\`impact\`) | \`call_sites\`, \`runtime_imports\`, \`type_only_imports\`, \`inbound_callers_complete\` |
| Trace route/handler/job/CLI/event | \`septum_slice\` | \`exact\` catalog match (\`METHOD target\`), parent-attributed chain, Slice UI (incl. Nitro, Laravel \`Route::match\`, FastAPI \`@router.websocket\`, NestJS \`@Sse()\` / \`@Version()\`) |
| Check proposed/existing boundaries | \`septum_boundary\` (\`enforcement?\`) | \`approved\` / \`rejected\` / \`unknown\`, violations, baseline diffs, recovery hints |
| Open Architecture UI | \`septum_app\` | Launches \`ui://septum/app.html\` panel |

## Context selection

Deep context supports indexed \`.ts\`, \`.tsx\`, \`.mts\`, and \`.cts\` declarations up to \`max_depth\` (default \`2\`, max \`4\`), ranked hop-first. It does not guarantee a complete dependency closure.

- Use \`max_bytes\` and \`max_depth\` only for deep context—never combine them with \`include_source\`, \`source_start_line\`, or \`source_line_limit\` (those select bounded source mode). \`inspect\` aliases \`context\`.
- Source mode includes target source by default; pass \`include_source: false\` for signatures/dependencies and follow \`next_start_line\` when truncated. One-hop delegation expansion is heuristic—inspect the target before treating it as a callee.
- For deep-context pagination, pass \`continuation\` with unchanged target, workspace, \`max_depth\`, and budget; restart on invalid/stale continuation. Capacity omissions differ from pagination.

## Workflow and evidence limits

1. Map first when domain or file is unknown; full map detail expands navigation, not declaration bodies.
2. Locate declarations and disambiguate via \`file_path\` or \`symbol_ref\`. Check freshness before relying on coordinates.
3. Read source/contracts, inspect diagnostics and omissions, and read further source as needed.
4. Before public-contract changes, inspect impact. \`inbound_callers_complete: false\` means callers are incomplete; risk is advisory.
5. Check proposed imports against policy, then verify workspace/domain/staged scope and run project checks. Proposal approval does not certify existing imports or all cycles.

- **Static ≠ runtime:** Imports ≠ calls; static chains ≠ execution order or runtime dispatch. Slice \`exact\` match applies to the catalog target; validation/schema/entity nodes are context, not guaranteed execution order.
- **Boundary verdicts:** \`approved\` covers only the evaluated static scope; \`rejected\` reports known violations (\`circular_dependency\`, etc.); \`unknown\` ≠ \`approved\`—inspect or recover missing evidence.
- **Resolver bounds:** Declaration support ≠ full module resolution. Rust/Cargo, Ruby, Java, and C# have bounded resolvers; dynamic loaders, macros, conditional builds, and missing binary metadata remain limited.
- **Multi-root & fallback:** Pass \`workspace_path\` across repos (or \`?workspace=\` on resources). Fall back to direct source inspection if MCP tools are unavailable or insufficient.

## Resources & Prompts

- **Resources:** \`septum://domains\`, \`septum://health\`, \`septum://boundaries\`, \`septum://apps\`, \`ui://septum/app.html\`, \`septum://domain/{name}\`.
- **Prompts:** \`open-apps\`, \`audit-coupling\`, \`check-staged\`, \`plan-refactor\`, \`trace-feature\`.

Report the operation and observed result without promising token savings, speed, complete caller discovery, or universal language coverage.
`;
