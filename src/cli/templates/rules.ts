export const SEPTUM_RULES_TEMPLATE = `# Septum: static code navigation and boundary checks

Use Septum to inspect indexed declarations, imports, domains and supported entrypoints. Its SQLite database stores extracted static evidence. Read freshness, coverage, diagnostics and omissions before relying on a result.

## Tool routing

| Task | Tool | Result |
| --- | --- | --- |
| Find domains and files | \`septum_map({action: "catalog", verbosity: "compact"})\` | Domain/file navigation, directed import relationships, static entrypoints and index health (also supports \`audit_architecture\`, \`register\`, \`sync\`, \`classify\`) |
| Audit architecture patterns | \`septum_map({action: "audit_architecture"})\` | Cross-module boundaries, intra-domain \`layer_policy\`, Go/TS DIP compliance, cohesion/stability, and phased refactoring roadmap |
| Inspect a declaration | \`septum_symbol({action: "locate", query: "<name>"})\` | Indexed coordinates, declaration reference, candidates or suggestions |
| Read implementation or bounded slice | \`septum_symbol({action: "context" \\| "read_slice", query: "<name>", file_path: "<path>"})\` | Deep TypeScript context (\`target_mode: "full" \\| "summary"\`), bounded source inspection, or hash-verified \`read_slice\` (\`STALE_SOURCE\` guard) |
| Inspect potential consumers | \`septum_symbol({action: "impact", query: "<name>"})\` | Import dependents, supported static call sites and inferred caller hints |
| Inspect an entrypoint | \`septum_slice({query: "<route or handler>", max_depth: 5})\` | Static catalog match and execution chain (updates interactive Slice UI view) |
| Check proposed imports | \`septum_boundary({scope: "file", file_path: "<path>", proposed_imports: [...], enforcement?: "strict" \\| "warn"})\` | Proposal decision and diagnostics under configured domain rules |
| Check staged or working-tree changes | \`septum_boundary({scope: "staged" \\| "working_tree", snapshot?: "save" \\| "diff"})\` | Boundary analysis using frozen staged source or uncommitted workspace diff (+ baseline diffs) |
| Open Architecture UI panel | \`septum_app({workspace_path?: "<path>"})\` | Launches the interactive \`ui://septum/app.html\` panel |

## Reading and acting on results

- Start with map when the relevant domain/file is unknown. Follow \`dependencies\`, \`entrypoints\`, \`health\` and \`next\`. Full detail expands navigation selection; use symbol for declaration bodies.
- Narrow ambiguous declarations with \`file_path\` or a returned \`symbol_ref\`. A found indexed declaration can still have stale or unavailable source.
- Choose \`context_mode: "deep"\` for supported TypeScript reference context. Choose \`context_mode: "source"\` for bounded source inspection. On the source path, \`include_source: false\` requests signature/dependency details.
- Deep-context \`max_bytes\` controls response serialization. Source-mode line limits are a different contract. A setting is not a guarantee of task completeness.
- Continue deep context with the returned \`continuation\` and unchanged selection/options. Inspect omission accounting and diagnostics.
- Before changing a public contract, inspect impact and the relevant consumers. Read \`inbound_callers_complete\` and the limits of \`inbound_callers\`; static caller evidence requires application checks.
- Proposal approval does not audit existing imports. Use all/domain/staged scopes for their corresponding audits.
- \`unknown\` is not approval. \`rejected\` reports detected violations such as \`forbidden_dependency\`, \`disallowed_dependency\` or \`circular_dependency\`. \`approved\` concerns only the evaluated static scope.
- Slice confidence describes query-to-catalog matching. Imports do not prove calls; related nodes do not establish execution order or runtime dispatch.
- If tools are unavailable or evidence is incomplete, inspect relevant source directly and verify the behavior with appropriate project checks.

## Language and workspace scope

Declaration extraction and import resolution have separate language-specific limits. Python (FastAPI \`@router.websocket\`), PHP (Laravel \`Route::match\`), TS/JS (NestJS \`@Sse()\` / \`@Version()\`, Nitro), Go, Rust, Ruby, Java and C# resolve supported local/manifest patterns; dynamic configuration, conditional builds, binary classpaths and runtime loading can remain unresolved or unsupported. Set \`workspace_path\` explicitly when selecting among repositories.

Generated client hooks need client enablement and a matching tool payload. Their presence does not prove that an edit was intercepted.
`;
