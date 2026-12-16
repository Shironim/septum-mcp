export type EnforcementMode = "strict" | "warn";

export type ArchetypeKind =
  | "controller"
  | "service"
  | "model"
  | "repository"
  | "action"
  | "job"
  | "event"
  | "listener"
  | "middleware"
  | "request"
  | "resource"
  | "route"
  | "util"
  | "view"
  | "config"
  | "parser"
  | "resolver"
  | "pipeline"
  | "server"
  | "unknown";

export type SymbolKind =
  | "class"
  | "interface"
  | "trait"
  | "enum"
  | "struct"
  | "method"
  | "function"
  | "type"
  | "property"
  | "constant"
  | "variable"
  | "component"
  | "view";

export type Visibility = "public" | "protected" | "private";

export interface FolderLabelEntry {
  label: string;
  note?: string;
  confirmed_at?: string;
}

export interface SeptumConfig {
  version: string;
  settings: {
    enforcement: EnforcementMode;
    db_path?: string;
    ignore_patterns?: string[];
    folder_labels?: Record<string, FolderLabelEntry>;
  };
  domains: Record<string, DomainConfig>;
}

export type DomainRole = "module" | "composition_root" | "shared" | "platform";

export interface LayerRule {
  layer: string;
  patterns?: string[];
  allowed_layers?: string[];
  forbidden_layers?: string[];
  forbidden_imports?: string[];
}

export interface ConcernRule {
  concern: string;
  call_patterns: string[];
  allowed_layers: string[];
  forbidden_layers?: string[];
}

export interface DomainConfig {
  root: string;
  role?: DomainRole;
  allowed_dependencies?: string[];
  forbidden_dependencies?: string[];
  archetypes?: Record<string, string>;
  layer_policy?: LayerRule[];
  description?: string;
}

export interface DomainRecord {
  id: number;
  name: string;
  root_path: string;
  role?: DomainRole;
  allowed_deps_json: string;
  forbidden_deps_json: string;
  archetypes_json: string;
  layer_policy_json?: string;
  created_at: string;
  updated_at: string;
}

export interface FileRecord {
  id: number;
  domain_id: number;
  path: string;
  archetype: ArchetypeKind;
  content_hash: string;
  line_count: number;
  mtime_ms: number;
  size_bytes: number;
  last_scanned_at: string;
}

export interface SymbolReference {
  file_path: string;
  language: string;
  name: string;
  kind: string;
  signature: string;
  start_line: number;
  end_line: number;
  indexed_content_hash: string;
  container?: string;
  receiver?: string;
}

export interface SymbolSelectionOptions {
  domain?: string;
  filePath?: string;
  reference?: SymbolReference;
}

export type SymbolCandidate = SymbolRecord & {
  file_path: string;
  domain_name: string;
  indexed_content_hash: string;
  symbol_ref: SymbolReference;
};

export interface SymbolRecord {
  id: number;
  file_id: number;
  name: string;
  kind: SymbolKind;
  signature: string;
  visibility: Visibility;
  line_start: number;
  line_end: number;
  line_count: number;
  nesting_depth: number;
}

export interface DependencyRecord {
  id: number;
  source_file_id: number;
  target_symbol_or_path: string;
  import_statement: string;
  line_number: number;
  is_external: boolean;
}

export interface ExtractedSymbol {
  name: string;
  kind: SymbolKind;
  signature: string;
  visibility: Visibility;
  line_start: number;
  line_end: number;
  line_count: number;
  nesting_depth?: number;
}

export interface ResolutionTarget {
  kind: "file" | "package";
  files: string[];
}
export interface ImportResolution {
  status:
    | "resolved"
    | "external"
    | "asset"
    | "unresolved"
    | "ambiguous"
    | "unsupported";
  targets: ResolutionTarget[];
  reason: string;
  coverage: "partial" | "conditional";
  resolver_revision: string;
  config_revision: string;
  source: { file: string; target: string };
}
export interface ImportRelationship {
  kind: "imports";
  index_coverage: "complete" | "partial";
  import_binding?: { kind: string; alias?: string };
  derivation: "source";
  source: {
    file: string;
    line: number;
    statement: string;
    indexed_content_hash: string;
  };
  resolution: ImportResolution;
  target_domains: string[];
  freshness: "current" | "stale" | "unavailable";
}

export interface ExtractedDependency {
  target: string;
  statement: string;
  line_number: number;
  is_external: boolean;
  imported_symbols?: string[];
}

export interface ParserDiagnostic {
  code:
    | "extractor_unavailable"
    | "grammar_unsupported"
    | "runtime_unavailable"
    | "grammar_missing"
    | "grammar_invalid"
    | "parse_failed"
    | "extraction_failed"
    | "syntax_recovery";
  message: string;
}

export interface ParsedFileAST {
  extraction?: {
    method:
      | "tree-sitter"
      | "fallback"
      | "template-scanner"
      | "embedded-script"
      | "unsupported";
    coverage: "partial" | "none";
  };
  diagnostics?: ParserDiagnostic[];
  status?: "parsed" | "unsupported" | "degraded";
  symbols: ExtractedSymbol[];
  dependencies: ExtractedDependency[];
}

export type BoundaryViolationRule =
  | "forbidden_dependency"
  | "disallowed_dependency"
  | "unmapped_domain"
  | "circular_dependency"
  | "layer_violation"
  | "forbidden_layer_import";

export interface BoundaryViolation {
  file: string;
  line: number;
  source_domain: string;
  target_domain: string;
  imported_target: string;
  rule: BoundaryViolationRule;
  message: string;
  pre_existing?: boolean;
}

export interface FileConnectionsSummary {
  imports_from: string[];
  imported_by_count: number;
  imported_by?: string[];
}

/** @deprecated Legacy declaration-catalog response; scheduled for removal in v0.7.0. */
export interface DomainCatalogResponse {
  domain: string;
  root: string;
  detail_level?: "compact" | "full";
  total_files?: number;
  showing_files?: number;
  allowed_dependencies: string[];
  forbidden_dependencies: string[];
  files: Array<{
    path: string;
    archetype: ArchetypeKind;
    line_count?: number;
    connections?: FileConnectionsSummary;
    declarations?: SymbolReference[];
    symbols: Array<{
      name: string;
      kind: SymbolKind;
      line_span?: string;
      methods_count?: number;
      properties_count?: number;
      properties?: string[];
      methods?: string[];
      signatures?: string[];
    }>;
  }>;
  agent_hint?: string;
}

/** Navigation facts omit source, signatures and declaration identities. */
export interface NavigationFile {
  path: string;
  domain: string;
  archetype: ArchetypeKind;
  symbol_count: number;
  anchor: string | null;
}
export interface NavigationQuery {
  domain?: string;
  name?: string;
  file_filter?: string;
  archetype_filter?: string;
  archetype?: string;
  detail_level?: "compact" | "full";
  dependency_granularity?: "summary" | "file";
  file_offset?: number;
  file_limit?: number;
  include_evidence?: boolean;
  include_capabilities?: boolean;
  include_analysis?: boolean;
}
export interface NavigationEntrypoint {
  method: string;
  target: string;
  file: string | null;
  handler: string;
}

export interface ExecutionChainNode {
  relationship?: {
    kind:
      | "imports"
      | "declares"
      | "member_of"
      | "calls"
      | "route_binding"
      | "schema_binding"
      | "implements";
    derivation: "source" | "inferred";
    source?: { file: string; line: number; statement?: string };
    reason: string;
  };
  parent_symbol?: string;
  depth?: number;

  stage:
    | "ingress"
    | "guard"
    | "validation"
    | "controller"
    | "action"
    | "service"
    | "orchestrator"
    | "use_case"
    | "domain"
    | "entity"
    | "side_effect"
    | "job"
    | "event"
    | "transaction"
    | "egress"
    | "repository"
    | string;
  symbol: string;
  domain?: string;
  file?: string;
  file_path?: string;
  line?: number;
  start_line?: number;
  description?: string;
  table?: string;
  schema_file?: string;
  columns_summary?: string;
  guards?: string[];
  mutations?: string[];
  emits?: string[];
  dispatches?: string[];
  semantic_analysis?: "lexical_heuristic";
  transactions?: boolean;
  locking?: boolean;
  n_plus_one_hints?: string[];
  observers?: string[];
  payload_props?: string[];
  response_contract?: {
    kind: "inertia" | "json" | "view";
    target?: string;
    props?: Array<{
      key: string;
      evaluation: "eager" | "closure" | "lazy" | "defer";
    }>;
  };
}

export interface VerticalSliceRecord {
  id: number;
  domain_id: number | null;
  feature_key: string | null;
  http_method: string;
  route_uri: string;
  route_name: string | null;
  controller_class: string;
  action_name: string;
  controller_file: string | null;
  controller_line: number;
  architecture_style: string;
  entry_kind: string;
  execution_chain_json: string;
  created_at: string;
}

export interface VerticalSliceTraceResponse {
  coverage?: "partial";
  diagnostics?: string[];
  next?: string[];
  candidate_count?: number;
  alternatives_omitted?: number;
  query: string;
  found: boolean;
  confidence?: "exact" | "inferred";
  is_exact_match?: boolean;
  architecture_style?: string;
  max_depth_applied?: number;
  entrypoint?: {
    method: string;
    uri: string;
    name?: string | null;
    controller: string;
    action: string;
    file?: string | null;
    line?: number;
  };
  chain?: ExecutionChainNode[];
  slice?: ExecutionChainNode[];
  alternatives?: Array<{
    method: string;
    uri: string;
    controller: string;
    action: string;
    file?: string | null;
    line?: number;
  }>;
  message: string;
}

export interface GetSymbolArgs {
  symbol: string;
  symbol_ref?: SymbolReference;
  query?: string;
  domain?: string;
  file_path?: string;
  include_dependencies?: boolean;
  include_source?: boolean;
  source_start_line?: number;
  source_line_limit?: number;
  budget_bytes?: number;
  semantic_depth?: number;
  format?: "json" | "text";
  workspace_path?: string;
}

export interface SymbolExactRange {
  start_line: number;
  end_line: number;
  total_lines: number;
}

export interface ResolvedOutboundCall {
  derivation?: "inferred";
  symbol: string;
  target_file?: string;
  target_range?: SymbolExactRange;
  domain?: string;
  is_resolved: boolean;
}

export interface SymbolComplexitySmell {
  is_high_complexity: boolean;
  threshold: number;
  total_lines: number;
  warning: string;
}

export interface GetSymbolDetailsResponse {
  symbol_ref: SymbolReference;
  visibility_semantics: "legacy_normalized";
  symbol: string;
  kind: SymbolKind | string;
  file_path: string;
  domain?: string;
  exact_range: SymbolExactRange;
  signature: string;
  visibility?: Visibility | string;
  dependencies_injected: string[];
  outbound_calls: string[];
  resolved_outbound_calls?: ResolvedOutboundCall[];
  complexity_smell?: SymbolComplexitySmell;
  sibling_methods?: string[];
  connected_files?: FileConnectionsSummary;
  relationships?: ImportRelationship[];
}

export interface GetSymbolImpactArgs {
  domain?: string;
  symbol: string;
  query?: string;
  file_path?: string;
  symbol_ref?: SymbolReference;
  format?: "json" | "text";
  workspace_path?: string;
}

export interface InboundCaller {
  file: string;
  caller: string;
  line: number;
  kind?: string;
  caller_kind?: string;
  domain?: string;
}

export interface GetSymbolImpactResponse {
  target_symbol: string;
  found_in_index: boolean;
  warning?: string;
  impact_summary: {
    total_dependents: number;
    risk_level: "low" | "medium" | "high" | "unknown";
    affected_files_count: number;
  };
  inbound_callers: InboundCaller[];
}

export interface IndexedDependency {
  source_file: string;
  source_domain: string;
  line_number: number;
  target: string;
  statement: string;
  is_external: boolean;
}

export interface DependencyQueryStore {
  getWorkspaceRootMeta(): string | undefined;
  getIndexedFilesForEvidence(
    sourceFile?: string,
  ): Array<{ path: string; content_hash: string; domain_id: number }>;
  getDomainsForEvidence(): Array<{ name: string; root_path: string }>;
  hasIndexedFile(path: string): boolean;
  getAllDependenciesWithDomains(
    sourceFile?: string,
  ): Array<IndexedDependency & { resolved_target_file?: string | null }>;
  getDependenciesForFiles(filePaths: string[]): IndexedDependency[];
  getDependenciesBySourceOrResolvedTarget?(
    paths: string[],
  ): Array<IndexedDependency & { resolved_target_file?: string | null }>;
  getNullResolvedInternalDependencies?(): Array<
    IndexedDependency & { resolved_target_file?: string | null }
  >;
  getIndexedFilesByPaths(
    filePaths: string[],
  ): Array<{ path: string; content_hash: string; domain_id: number }>;
  getAllFileSummaries(): Array<{ id: number; domain_id: number; path: string }>;
  getAllInternalDependencyTargets(): Array<{
    source_file_id: number;
    target_symbol_or_path: string;
  }>;
  findImpactMethodCandidates(
    trimmed: string,
    container: string,
    method: string,
    domain?: string,
  ): Array<{
    name: string;
    kind: string;
    signature: string;
    line_start: number;
    line_end: number;
    file_path: string;
    domain_name?: string | null;
  }>;
  findImpactContainerCandidates(
    trimmed: string,
    container: string,
    domain?: string,
  ): Array<{
    name: string;
    kind: string;
    line_start: number;
    line_end: number;
    file_path: string;
    domain_name?: string | null;
  }>;
  queryDependenciesForImpact(patterns: {
    container: string;
    trimmed: string;
    stems: string[];
  }): Array<{
    file: string;
    line_number: number;
    target_symbol_or_path: string;
    import_statement: string;
    domain_name?: string | null;
  }>;
  findSameDirectoryPackageFiles(
    dirs: string[],
  ): Array<{ path: string; domain_name: string | null }>;
  findSymbolsForFiles(filePaths: string[]): Array<{
    name: string;
    kind: string;
    signature: string;
    line_start: number;
    line_end: number;
    path: string;
  }>;
  findFileSymbolNames(cleanPath: string): string[];
  queryDependenciesForFileInbound(
    cleanPath: string,
    baseName: string,
    symbolNames: string[],
  ): Array<{
    file: string;
    target: string;
    stmt: string;
  }>;
}
