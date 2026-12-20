import { z } from "zod";
import { DomainRoleSchema, LayerRuleSchema } from "../../core/config/schema.ts";
import {
  extractSingleStringFallback,
  withAliases,
  WORKSPACE_PATH_ALIASES,
  WORKSPACE_PATH_ALIAS_KEYS,
} from "./shared.ts";

function normalizeDomainCatalogArgs(raw: unknown): unknown {
  const coerced = extractSingleStringFallback(raw, "domain", [
    ...WORKSPACE_PATH_ALIAS_KEYS,
    "target_path",
    "path",
    "archetype_filter",
    "archetype",
    "archetypeFilter",
    "type",
    "verbosity",
    "detailLevel",
    "mode",
    "dependency_granularity",
    "dependencyGranularity",
    "format",
    "output_format",
    "outputFormat",
    "file_filter",
    "fileFilter",
    "file",
    "filter",
  ]);
  if (typeof coerced !== "object" || coerced === null || Array.isArray(coerced))
    return coerced;
  const obj = withAliases(coerced, {
    domain_name: "domain",
    domainName: "domain",
    name: "domain",
    archetype: "archetype_filter",
    archetypeFilter: "archetype_filter",
    type: "archetype_filter",
    detailLevel: "verbosity",
    mode: "verbosity",
    dependencyGranularity: "dependency_granularity",
    output_format: "format",
    outputFormat: "format",
    fileFilter: "file_filter",
    file: "file_filter",
    filter: "file_filter",
    includeEvidence: "include_evidence",
    includeCapabilities: "include_capabilities",
    includeAnalysis: "include_analysis",
    includeRiskSignals: "include_risk_signals",
    includeManifestDeps: "include_manifest_deps",
    ...WORKSPACE_PATH_ALIASES,
    target_path: "workspace_path",
    path: "workspace_path",
  }) as Record<string, unknown>;
  if (obj.domain !== undefined && obj.name === undefined) {
    obj.name = obj.domain;
  } else if (obj.name !== undefined && obj.domain === undefined) {
    obj.domain = obj.name;
  }
  if (obj.archetype_filter !== undefined && obj.archetype === undefined) {
    obj.archetype = obj.archetype_filter;
  } else if (
    obj.archetype !== undefined &&
    obj.archetype_filter === undefined
  ) {
    obj.archetype_filter = obj.archetype;
  }
  if (obj.full === true && obj.verbosity === undefined) {
    obj.verbosity = "full";
  }
  if (obj.format === "compact" || obj.format === "full") {
    if (obj.verbosity === undefined) obj.verbosity = obj.format;
    delete obj.format;
  }
  return obj;
}

export const GetDomainCatalogSchema = z.preprocess(
  normalizeDomainCatalogArgs,
  z.object({
    domain: z.string().optional(),
    name: z.string().optional(),
    archetype_filter: z.string().optional(),
    archetype: z.string().optional(),
    verbosity: z
      .enum(["summary", "compact", "full"])
      .optional()
      .default("compact"),
    dependency_granularity: z.enum(["summary", "file"]).optional(),
    format: z.enum(["json", "text"]).optional().default("text"),
    file_filter: z.string().optional(),
    file_offset: z.number().int().nonnegative().optional(),
    file_limit: z.number().int().min(1).max(100).optional(),
    edge_offset: z.number().int().nonnegative().optional(),
    edge_limit: z.number().int().min(1).max(200).optional(),
    include_evidence: z.boolean().optional(),
    include_capabilities: z.boolean().optional(),
    include_analysis: z.boolean().optional(),
    include_risk_signals: z.boolean().optional(),
    include_manifest_deps: z.boolean().optional(),
    workspace_path: z.string().optional(),
  }),
);
export type GetDomainCatalogArgs = z.infer<typeof GetDomainCatalogSchema>;

export function normalizeRegisterDomainArgs(raw: unknown): unknown {
  const coerced = extractSingleStringFallback(raw, "domain", [
    "domain_root",
    "root",
    "root_path",
    "rootPath",
    "path",
    "root_dir",
    ...WORKSPACE_PATH_ALIAS_KEYS,
  ]);
  if (typeof coerced !== "object" || coerced === null || Array.isArray(coerced))
    return coerced;
  const obj = withAliases(coerced, {
    name: "domain",
    domain_name: "domain",
    domainName: "domain",
    domain_root: "domain_root",
    root: "domain_root",
    root_path: "domain_root",
    rootPath: "domain_root",
    path: "domain_root",
    allowedDependencies: "allowed_dependencies",
    allowed: "allowed_dependencies",
    forbiddenDependencies: "forbidden_dependencies",
    forbidden: "forbidden_dependencies",
    archetype: "archetypes",
    ingestNow: "ingest_now",
    ...WORKSPACE_PATH_ALIASES,
  }) as Record<string, unknown>;
  if (obj.domain !== undefined && obj.name === undefined) {
    obj.name = obj.domain;
  } else if (obj.name !== undefined && obj.domain === undefined) {
    obj.domain = obj.name;
  }
  return obj;
}

export const RegisterDomainSchema = z.preprocess(
  normalizeRegisterDomainArgs,
  z.object({
    domain: z.string().min(1, "Domain name/identifier is required"),
    name: z.string().optional(),
    domain_root: z.string().min(1, "Domain root path is required"),
    role: DomainRoleSchema.optional(),
    description: z.string().optional(),
    allowed_dependencies: z.array(z.string()).optional(),
    forbidden_dependencies: z.array(z.string()).optional(),
    archetypes: z.record(z.string(), z.string()).optional(),
    layer_policy: z.array(LayerRuleSchema).optional(),
    ingest_now: z.boolean().optional().default(false),
    workspace_path: z.string().optional(),
  }),
);
export type RegisterDomainArgs = z.infer<typeof RegisterDomainSchema>;

function normalizeMapToolArgs(raw: unknown): unknown {
  const coerced = extractSingleStringFallback(raw, "domain", [
    ...WORKSPACE_PATH_ALIAS_KEYS,
    "target_path",
    "path",
    "action",
    "verbosity",
    "detailLevel",
    "mode",
    "dependency_granularity",
    "dependencyGranularity",
    "format",
    "output_format",
    "outputFormat",
    "archetype_filter",
    "archetype",
    "archetypeFilter",
    "type",
    "file_filter",
    "fileFilter",
    "file",
    "filter",
    "folder_path",
    "folderPath",
    "label",
    "note",
    "description",
    "domain_root",
    "root",
    "root_path",
    "rootPath",
  ]);
  if (typeof coerced !== "object" || coerced === null || Array.isArray(coerced))
    return coerced;
  const rawObj = coerced as Record<string, unknown>;
  const isClassifyIntent =
    rawObj.action === "classify" ||
    (rawObj.label !== undefined &&
      rawObj.domain_root === undefined &&
      rawObj.root === undefined &&
      rawObj.domain === undefined &&
      rawObj.name === undefined);
  const obj = withAliases(coerced, {
    domain_name: "domain",
    domainName: "domain",
    name: "domain",
    archetype: "archetype_filter",
    archetypeFilter: "archetype_filter",
    type: "archetype_filter",
    detailLevel: "verbosity",
    mode: "verbosity",
    dependencyGranularity: "dependency_granularity",
    verifyContent: "verify_content",
    pruneEmpty: "prune_empty",
    includeEvidence: "include_evidence",
    includeCapabilities: "include_capabilities",
    includeAnalysis: "include_analysis",
    includeRiskSignals: "include_risk_signals",
    includeManifestDeps: "include_manifest_deps",
    edgeOffset: "edge_offset",
    edgeLimit: "edge_limit",
    folderPath: "folder_path",
    ...(isClassifyIntent ? { path: "folder_path" } : { path: "domain_root" }),
    output_format: "format",
    outputFormat: "format",
    fileFilter: "file_filter",
    file: "file_filter",
    filter: "file_filter",
    root_path: "root",
    rootPath: "root",
    allowedDependencies: "allowed_dependencies",
    allowed: "allowed_dependencies",
    forbiddenDependencies: "forbidden_dependencies",
    forbidden: "forbidden_dependencies",
    archetypes: "archetypes",
    ingestNow: "ingest_now",
    ...WORKSPACE_PATH_ALIASES,
  }) as Record<string, unknown>;

  if (obj.domain !== undefined && obj.name === undefined) {
    obj.name = obj.domain;
  } else if (obj.name !== undefined && obj.domain === undefined) {
    obj.domain = obj.name;
  }

  if (obj.archetype_filter !== undefined && obj.archetype === undefined) {
    obj.archetype = obj.archetype_filter;
  } else if (
    obj.archetype !== undefined &&
    obj.archetype_filter === undefined
  ) {
    obj.archetype_filter = obj.archetype;
  }

  if (obj.full === true && obj.verbosity === undefined) {
    obj.verbosity = "full";
  }
  if (obj.format === "compact" || obj.format === "full") {
    if (obj.verbosity === undefined) obj.verbosity = obj.format;
    delete obj.format;
  }

  if (!obj.action) {
    if (obj.folder_path !== undefined || obj.label !== undefined) {
      obj.action = "classify";
    } else if (obj.domain_root !== undefined || obj.ingest_now !== undefined) {
      obj.action = "register";
    } else {
      obj.action = "catalog";
    }
  }

  return obj;
}

export const MapToolSchema = z.preprocess(
  normalizeMapToolArgs,
  z.object({
    action: z
      .enum([
        "catalog",
        "register",
        "unregister",
        "sync",
        "classify",
        "audit_architecture",
      ])
      .optional()
      .default("catalog"),
    domain: z.string().optional(),
    name: z.string().optional(),
    verbosity: z
      .enum(["summary", "compact", "full"])
      .optional()
      .default("compact"),
    dependency_granularity: z.enum(["summary", "file"]).optional(),
    format: z.enum(["json", "text"]).optional().default("text"),
    archetype_filter: z.string().optional(),
    archetype: z.string().optional(),
    file_filter: z.string().optional(),
    file_offset: z.number().int().nonnegative().optional(),
    file_limit: z.number().int().min(1).max(100).optional(),
    edge_offset: z.number().int().nonnegative().optional(),
    edge_limit: z.number().int().min(1).max(200).optional(),
    include_evidence: z.boolean().optional(),
    include_capabilities: z.boolean().optional(),
    include_analysis: z.boolean().optional(),
    include_risk_signals: z.boolean().optional(),
    include_manifest_deps: z.boolean().optional(),
    verify_content: z.boolean().optional(),
    rebuild: z.boolean().optional(),
    prune_empty: z.boolean().optional(),
    folder_path: z.string().optional(),
    label: z.string().optional(),
    note: z.string().optional(),
    remove: z.boolean().optional(),
    domain_root: z.string().optional(),
    role: DomainRoleSchema.optional(),
    description: z.string().optional(),
    allowed_dependencies: z.array(z.string()).optional(),
    forbidden_dependencies: z.array(z.string()).optional(),
    archetypes: z.record(z.string(), z.string()).optional(),
    layer_policy: z.array(LayerRuleSchema).optional(),
    ingest_now: z.boolean().optional().default(false),
    workspace_path: z.string().optional(),
  }),
);
export type MapToolArgs = z.infer<typeof MapToolSchema>;
