import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { WorkspaceContext } from "./workspace-manager.ts";
import {
  MapToolSchema,
  SymbolToolSchema,
  SliceToolSchema,
  BoundaryToolSchema,
} from "./schemas.ts";
import { handleMapTool } from "./tools/map.ts";
import { handleSymbolTool } from "./tools/symbol.ts";
import { handleSliceTool } from "./tools/slice.ts";
import { handleBoundaryTool } from "./tools/boundary.ts";

function defineTool<Name extends string, Args>(
  definition: Omit<Tool, "name"> & {
    name: Name;
    schema: { parse(input: unknown): Args };
    _meta?: Record<string, unknown>;
    execute(
      ctx: WorkspaceContext,
      args: Args,
      signal?: AbortSignal,
    ):
      | ReturnType<typeof handleMapTool>
      | ReturnType<typeof handleSymbolTool>
      | ReturnType<typeof handleSliceTool>
      | ReturnType<typeof handleBoundaryTool>;
  },
) {
  const { name, description, inputSchema, _meta, schema, execute } = definition;
  return {
    name,
    description,
    inputSchema,
    _meta,
    parse(input: unknown) {
      const args = schema.parse(input ?? {});
      return {
        name,
        args,
        execute: (ctx: WorkspaceContext, signal?: AbortSignal) =>
          execute(ctx, args, signal),
      };
    },
  };
}

const SEPTUM_APP_URI = "ui://septum/app.html";

export const TOOL_CATALOG = [
  defineTool({
    name: "septum_map",
    schema: MapToolSchema,
    execute: (ctx, args, signal) =>
      handleMapTool(ctx.repo, ctx.config, args, ctx.root, signal, ctx.pipeline),
    description:
      "Inspect workspace architecture, register or unregister domains, run incremental index sync, classify non-domain folders, or audit architecture patterns. action='catalog' (default) returns domain topology, cross-domain import adjacency (with policy_status), file neighborhoods, static entrypoints, workspace_revision, and index health (set dependency_granularity='file' for file-to-file edges, include_analysis=true for Tarjan SCC cycles, cheapest_cut, coupling hubs, and orphan files). action='audit_architecture' audits cross-module boundaries, intra-domain layer_policy, Go/TS DIP compliance (interface vs concrete), cycle cuts, and returns a phased refactoring roadmap. action='register' adds a bounded-context domain and optionally ingests it. action='unregister' removes a declared domain and cleans dangling references from SQLite SSOT. action='sync' runs incremental re-indexing (optional prune_empty=true removes empty domains). action='classify' assigns a confirmed label to an unclassified non-domain folder. Example: {action:'catalog',domain:'mcp'}.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "catalog",
            "register",
            "unregister",
            "sync",
            "classify",
            "audit_architecture",
          ],
          default: "catalog",
          description:
            "Sub-operation to execute: 'catalog', 'register', 'unregister', 'sync', 'classify', or 'audit_architecture'.",
        },
        domain: {
          type: "string",
          description:
            "Target domain name (e.g. 'orders', 'core'). If omitted in catalog action, returns project-wide Macro Semantic Map.",
        },
        detail_level: {
          type: "string",
          enum: ["summary", "compact", "full"],
          default: "compact",
          description:
            "Navigation extent: compact selects up to 40 files (or submodule zoom-in for large domains >25 files), full up to 100. Neither includes signatures or source; use septum_symbol for declaration inspection.",
        },
        dependency_granularity: {
          type: "string",
          enum: ["summary", "file"],
          default: "summary",
          description:
            "Edge granularity for action='catalog': 'summary' (default token-efficient domain/submodule edges) or 'file' (file-to-file edges with import line numbers and sample statements; capped at 50 edges by default).",
        },
        edge_offset: {
          type: "number",
          description:
            "0-based offset for dependency edge pagination in action='catalog'.",
        },
        edge_limit: {
          type: "number",
          description:
            "Maximum dependency edges to return in action='catalog' (1..200; defaults to 50 for dependency_granularity='file' and 100 for 'summary').",
        },
        verify_content: {
          type: "boolean",
          default: true,
          description:
            "For action='sync': verify file hashes on disk in addition to stat metadata.",
        },
        rebuild: {
          type: "boolean",
          default: false,
          description:
            "For action='sync': force full AST re-parse across indexed files.",
        },
        prune_empty: {
          type: "boolean",
          default: false,
          description:
            "For action='sync': prune domains that currently have 0 indexed files and clean dangling policy references.",
        },
        folder_path: {
          type: "string",
          description:
            "For action='classify': workspace-relative folder path to label (e.g. 'server', 'fixtures').",
        },
        label: {
          type: "string",
          description:
            "For action='classify': user-confirmed purpose label (e.g. 'tooling', 'auxiliary', 'fixtures', 'non_domain', 'ignored').",
        },
        note: {
          type: "string",
          description:
            "For action='classify': optional short note explaining why this folder is outside domains.",
        },
        remove: {
          type: "boolean",
          default: false,
          description:
            "For action='classify': remove a previously confirmed folder label.",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          default: "text",
          description:
            "Output format: 'text' (default token-efficient compact markdown summary) or 'json' (structured navigation/v1 payload).",
        },
        archetype_filter: {
          type: "string",
          description:
            "Optional archetype filter (e.g. 'service', 'model', 'controller', 'repository').",
        },
        file_filter: {
          type: "string",
          description:
            "Optional substring filter to inspect specific file(s) within the domain.",
        },
        file_offset: {
          type: "integer",
          minimum: 0,
          description:
            "Start of the catalog file page; copy next_file_offset from pagination.",
        },
        file_limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description:
            "Optional navigation selection limit. Small scopes return together; pagination appears only when files remain.",
        },
        include_evidence: {
          type: "boolean",
          description:
            "Opt in to up to 20 raw import-evidence records; requires file_filter matching exactly one file.",
        },
        include_capabilities: {
          type: "boolean",
          description:
            "Opt in to language/parser capabilities; omitted from navigation by default.",
        },
        include_analysis: {
          type: "boolean",
          description:
            "Opt in to Tarjan SCC circular dependency and static-import orphan file analysis in action='catalog'.",
        },
        include_risk_signals: {
          type: "boolean",
          description:
            "Opt in to heuristic risk signals (filesystem TOCTOU and partial contract copies) in action='audit_architecture'.",
        },
        include_manifest_deps: {
          type: "boolean",
          description:
            "Enable or disable unused manifest dependency checks in action='audit_architecture' (default: true, scoped to indexed ecosystems).",
        },
        root: {
          type: "string",
          description:
            "Root directory path for domain registration (action='register').",
        },
        role: {
          type: "string",
          enum: ["module", "composition_root", "shared", "platform"],
          description:
            "Architectural role of the domain (action='register'). 'composition_root' allows wiring configured domains without listing every module in allowed_dependencies.",
        },
        description: {
          type: "string",
          description:
            "Architectural purpose of the domain (action='register').",
        },
        allowed_dependencies: {
          type: "array",
          items: { type: "string" },
          description:
            "List of domain names this domain is allowed to import (action='register').",
        },
        forbidden_dependencies: {
          type: "array",
          items: { type: "string" },
          description:
            "List of domain names strictly forbidden from being imported (action='register').",
        },
        archetypes: {
          type: "object",
          description: "Layer archetypes mapping (action='register').",
        },
        layer_policy: {
          type: "array",
          description:
            "Intra-domain layer rules (action='register'): [{ layer, patterns?, allowed_layers?, forbidden_layers?, forbidden_imports? }].",
        },
        ingest_now: {
          type: "boolean",
          default: false,
          description:
            "Whether to immediately run AST ingestion on domain files upon registration.",
        },
        workspace_path: {
          type: "string",
          description:
            "Explicit workspace root path. Specifies the target project root in multi-root environments.",
        },
      },
      required: [],
    },
  }),
  defineTool({
    name: "septum_symbol",
    schema: SymbolToolSchema,
    execute: (ctx, args, signal) =>
      handleSymbolTool(
        ctx.repo,
        ctx.config,
        args,
        ctx.pipeline,
        ctx.root,
        signal,
      ),
    description:
      "Locate symbols, read context or bounded hash-verified slices, or inspect refactor impact. Actions: 'locate' (default search), 'context'/'inspect' (declaration + TypeScript references within budget_bytes or bounded polyglot source), 'read_slice' (by symbol_ref or file_path+start_line/end_line with STALE_SOURCE guard), 'impact' (static dependents/callers). Example: {action:'context',query:'handleOrder',file_path:'src/orders.ts'}.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["locate", "context", "inspect", "impact", "read_slice"],
          default: "locate",
          description:
            "'locate' finds declarations; 'context' (or 'inspect') retrieves declaration source along with local/import-bound supporting declarations for TypeScript within budget_bytes, or bounded source for polyglot files; 'impact' reports static caller hints; 'read_slice' reads bounded source by symbol_ref or file_path+lines with hash validation (STALE_SOURCE). Example: {action:'context',query:'submit',file_path:'src/submit.ts'}.",
        },
        query: {
          type: "string",
          description:
            "Symbol name, call syntax (e.g. 'OrderController::cancelOrder'), or search query.",
        },
        domain: {
          type: "string",
          description: "Optional domain filter (e.g. 'orders').",
        },
        file_path: {
          type: "string",
          description:
            "Exact indexed repository-relative file path. Use it to select one candidate when names are ambiguous.",
        },
        symbol_ref: {
          type: "object",
          description:
            "Declaration reference returned by locate or catalog. Stale indexed fingerprints are refused.",
          properties: {
            file_path: { type: "string", minLength: 1 },
            language: { type: "string", minLength: 1 },
            name: { type: "string", minLength: 1 },
            kind: { type: "string", minLength: 1 },
            signature: { type: "string" },
            start_line: { type: "integer", minimum: 1 },
            end_line: { type: "integer", minimum: 1 },
            indexed_content_hash: { type: "string", minLength: 1 },
            container: { type: "string" },
            receiver: { type: "string" },
          },
          required: [
            "file_path",
            "language",
            "name",
            "kind",
            "signature",
            "start_line",
            "end_line",
            "indexed_content_hash",
          ],
        },
        include_source: {
          type: "boolean",
          description:
            "Explicit true selects bounded source; explicit false selects declaration details without source. Omit for deep TypeScript context or default polyglot source. Source hashes must match disk.",
        },
        source_start_line: {
          type: "number",
          minimum: 1,
          description:
            "First line within symbol range for action='context'/'inspect' (use start_line for action='read_slice').",
        },
        source_end_line: {
          type: "integer",
          minimum: 1,
          description: "Alias for end_line when using action='read_slice'.",
        },
        start_line: {
          type: "integer",
          minimum: 1,
          description:
            "First line (1-based) for action='read_slice' (defaults to symbol_ref.start_line or 1).",
        },
        end_line: {
          type: "integer",
          minimum: 1,
          description:
            "Inclusive end line to return for action='read_slice' (bounded by source_line_limit).",
        },
        source_line_limit: {
          type: "number",
          minimum: 1,
          maximum: 200,
          description:
            "Select bounded source inspection with this line limit (capped at 200). Bounded mode uses 120 lines when omitted.",
        },
        semantic_depth: {
          type: "integer",
          minimum: 1,
          maximum: 2,
          description:
            "For bounded source inspection: set 2 to enable one-hop heuristic delegated implementation expansion.",
        },
        expected_content_hash: {
          type: "string",
          minLength: 1,
          description:
            "Optional SHA-256 content hash for action='read_slice'; returns status='stale_source' (STALE_SOURCE) if file changed on disk.",
        },
        context_mode: {
          type: "string",
          enum: ["deep", "source"],
          description:
            "Explicit context mode. deep selects referenced TypeScript declarations; source selects bounded source inspection. Omit for legacy automatic selection.",
        },
        include_dependencies: {
          type: "boolean",
          default: true,
          description:
            "Whether to include injected dependencies and outbound calls.",
        },
        budget_bytes: {
          type: "integer",
          minimum: 2048,
          maximum: 2097152,
          default: 16384,
          description:
            "For deep TypeScript context (including inspect alias): maximum UTF-8 bytes of the serialized MCP tool result, including evidence and continuation. Do not combine with bounded source options.",
        },
        max_depth: {
          type: "integer",
          minimum: 1,
          maximum: 4,
          default: 2,
          description:
            "For deep TypeScript context: maximum import edge depth to traverse from the target declaration (default: 2, min: 1, max: 4).",
        },
        target_mode: {
          type: "string",
          enum: ["full", "summary"],
          default: "full",
          description:
            "For action='context': 'full' (default) includes target implementation at hop=0; 'summary' emits only target signature at hop=0 so hop=1 callees fit on page 1.",
        },
        continuation: {
          type: "string",
          minLength: 1,
          maxLength: 4096,
          description:
            "For action='context': copy the previous page token with the same target and budget.",
        },
        limit: {
          type: "number",
          description: "Maximum results to return for locate (default: 10).",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          default: "text",
          description:
            "Output format: 'text' (default token-efficient compact summary) or 'json' (structured payload).",
        },
        workspace_path: {
          type: "string",
          description:
            "Explicit workspace root path. Specifies the target project root in multi-root environments.",
        },
      },
      required: [],
    },
  }),
  defineTool({
    name: "septum_slice",
    schema: SliceToolSchema,
    execute: (ctx, args, signal) =>
      handleSliceTool(ctx.repo, ctx.config, args, ctx.root, signal),
    _meta: {
      ui: {
        resourceUri: SEPTUM_APP_URI,
        visibility: ["model", "app"],
      },
    },
    description:
      "Trace a cataloged static entrypoint (HTTP route, handler, job, CLI command, or event) to related nodes with evidence and diagnostics, updating the interactive Slice UI view. Static matches do not prove runtime reachability or order. Example: {query:'POST /orders/{id}/pay',max_depth:5}.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Route URI (e.g. 'POST /orders/{id}/pay'), action (e.g. 'OrderController@pay'), or high-level task intent.",
        },
        controller_file: {
          type: "string",
          minLength: 1,
          description:
            "Exact catalog controller/handler file copied from an ambiguity candidate. Filters target selection.",
        },
        max_depth: {
          type: "number",
          default: 5,
          minimum: 1,
          maximum: 8,
          description:
            "Maximum depth to trace (default: 5, min: 1, max: 8). Use 6-8 for deep Event/Job/Queue traces.",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          default: "text",
          description:
            "Output format: 'text' (default token-efficient compact summary) or 'json' (structured payload).",
        },
        workspace_path: {
          type: "string",
          description:
            "Explicit workspace root path. Specifies the target project root in multi-root environments.",
        },
      },
      required: ["query"],
    },
  }),
  defineTool({
    name: "septum_boundary",
    schema: BoundaryToolSchema,
    execute: (ctx, args, _signal) =>
      handleBoundaryTool(ctx.evaluator, ctx.config, args, ctx.repo, ctx.root),
    description:
      "Validate imports against domain boundaries and circular-dependency rules. Scopes: 'file' (with proposed_imports before writing imports), 'staged' (before commit), 'working_tree' (uncommitted changes), 'domain', or 'all' (supports snapshot='save'|'diff'|'clear'). Do NOT use to read code or locate symbols. Example: {scope:'file',file_path:'src/order/service.ts',proposed_imports:['../billing/repo']}.",
    inputSchema: {
      type: "object",
      properties: {
        max_bytes: {
          type: "integer",
          minimum: 512,
          maximum: 2097152,
          description:
            "Optional maximum UTF-8 byte size of the serialized tool result. Narrow the scope if the complete verdict and evidence exceed it.",
        },
        scope: {
          type: "string",
          enum: ["file", "staged", "working_tree", "all", "domain"],
          description:
            "'file' evaluates proposed imports against domain policies; 'staged' audits git index changes; 'working_tree' (or 'changed') audits uncommitted staged, unstaged, and untracked changes; 'domain' checks a specific domain's violations; 'all' (default when no file/domain/staged is provided) audits the entire workspace.",
        },
        severity: {
          type: "string",
          enum: ["all", "violations_only"],
          default: "all",
          description:
            "Filter boundary audit output: 'all' (default) includes violations and unlisted dependency warnings; 'violations_only' suppresses warning lists while keeping total_warnings count.",
        },
        enforcement: {
          type: "string",
          enum: ["strict", "warn"],
          description:
            "Optional per-call enforcement override ('strict' rejects any unlisted cross-domain or unmapped internal dependencies; 'warn' only rejects explicit forbidden_dependencies). Defaults to project config.",
        },
        file_path: {
          type: "string",
          description:
            "Path of the file being edited or created (scope='file' only). Use either file_path or file_paths.",
        },
        file_paths: {
          type: "array",
          items: { type: "string" },
          description:
            "Non-empty list of file paths for batch proposed-import checks (scope='file' only).",
        },
        proposed_imports: {
          type: "array",
          items: { type: "string" },
          description:
            "List of proposed import statements or target symbols (scope='file' only).",
        },
        domain: {
          type: "string",
          description:
            "Registered domain name, required for scope='domain'; optional for staged/file checks.",
        },
        staged: {
          type: "boolean",
          description: "Convenience flag equivalent to scope='staged'.",
        },
        snapshot: {
          type: "string",
          enum: ["save", "diff", "clear"],
          description:
            "Baseline snapshot policy diff: 'save' stores current violations/warnings as baseline (scope='all'|'domain'), 'diff' reports only new violations vs baseline while keeping pre-existing ones as advisory debt, 'clear' deletes the saved snapshot.",
        },
        force_baseline: {
          type: "boolean",
          default: false,
          description:
            "When snapshot='save' encounters incomplete/unresolved import evidence, save known evaluated violations/warnings as a partial baseline instead of rejecting.",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          default: "text",
          description:
            "Output format: 'text' (default token-efficient compact summary) or 'json' (structured payload).",
        },
        workspace_path: {
          type: "string",
          description:
            "Explicit workspace root path. Specifies the target project root in multi-root environments.",
        },
      },
      required: [],
    },
  }),
  defineTool({
    name: "septum_app",
    schema: z.object({ workspace_path: z.string().optional() }),
    execute: (ctx, _args, signal) =>
      handleMapTool(
        ctx.repo,
        ctx.config,
        {
          action: "catalog",
          detail_level: "compact",
          format: "json",
          ingest_now: false,
        },
        ctx.root,
        signal,
      ),
    _meta: {
      ui: {
        resourceUri: SEPTUM_APP_URI,
        visibility: ["model", "app"],
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Septum Architecture" },
          { type: "global", title: "Septum" },
        ],
      },
    },
    description:
      "Open the Septum Architecture UI panel in the side pane or sidebar.",
    inputSchema: {
      type: "object",
      properties: {
        workspace_path: {
          type: "string",
          description:
            "Explicit workspace root path. Specifies the target project root in multi-root environments.",
        },
      },
      required: [],
    },
  }),
];

export type ToolAccessMode = "read" | "write";

/**
 * Single source of truth for workspace lock mode ("read" vs "write") across
 * the MCP server and programmatic engine entrypoints.
 */
export function resolveToolAccessMode(
  toolName: string,
  args?: Record<string, unknown>,
): ToolAccessMode {
  const action = typeof args?.action === "string" ? args.action : undefined;
  switch (toolName) {
    case "septum_map":
      return action === "register" ||
        action === "unregister" ||
        action === "sync" ||
        action === "classify"
        ? "write"
        : "read";
    case "septum_symbol":
      return !action || action === "locate" ? "write" : "read";
    case "septum_slice":
      return "write";
    case "septum_boundary":
      return args?.snapshot === "save" || args?.snapshot === "clear"
        ? "write"
        : "read";
    case "septum_app":
    default:
      return "read";
  }
}

export function parseToolRequest(name: string, args: unknown) {
  const tool = TOOL_CATALOG.find((entry) => entry.name === name);
  if (!tool) throw new Error(`Unknown tool: '${name}'`);
  return tool.parse(args);
}
