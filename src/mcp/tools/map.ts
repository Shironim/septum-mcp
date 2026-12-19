import { buildImportRelationships } from "../../core/resolver/dependency-analysis.ts";
import { auditWorkspaceArchitecture } from "../../core/architecture/audit-architecture.ts";
import { registerDomainPolicy } from "../../core/config/domain-registration.ts";
import { classifyWorkspaceFolder } from "../../core/config/folder-classification.ts";
import type { ValidatedSeptumConfig } from "../../core/config/schema.ts";
import type { SeptumRepository } from "../../core/database/repository.ts";
import {
  buildNavigation,
  NAVIGATION_SCHEMA,
} from "../../core/discovery/navigation.ts";
import { IngestionPipeline } from "../../core/ingestion/pipeline.ts";
import { SemanticSliceExtractorRegistry } from "../../core/slice/registry.ts";
import { getParserCapabilities } from "../../core/parser/language-capabilities.ts";
import {
  getCachedRuntimeVersion,
  type RuntimeVersionMeta,
} from "../../core/runtime/version-check.ts";
import { formatMapAsText } from "../formatters/compact-text.ts";
import type {
  GetDomainCatalogArgs,
  MapToolArgs,
  RegisterDomainArgs,
} from "../schemas.ts";

export type { GetDomainCatalogArgs, MapToolArgs, RegisterDomainArgs };

export async function handleMapTool(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: MapToolArgs,
  workspaceRoot?: string,
  signal?: AbortSignal,
  pipeline?: IngestionPipeline,
) {
  const action = args.action || "catalog";

  switch (action) {
    case "register":
      return await handleRegisterDomain(
        repo,
        config,
        args,
        workspaceRoot,
        signal,
      );

    case "unregister":
      return handleUnregisterDomain(repo, config, args, workspaceRoot);

    case "sync":
      return await handleSyncMap(
        repo,
        config,
        args,
        workspaceRoot,
        signal,
        pipeline,
      );

    case "classify":
      return handleClassifyFolder(repo, config, args, workspaceRoot);

    case "audit_architecture":
      return await handleAuditArchitecture(repo, config, args, workspaceRoot);

    case "catalog":
    default:
      return handleGetDomainCatalog(repo, config, args, workspaceRoot);
  }
}

async function handleAuditArchitecture(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: Partial<MapToolArgs>,
  workspaceRoot?: string,
) {
  const root =
    workspaceRoot ??
    args.workspace_path ??
    repo.getMeta("workspace_root") ??
    process.cwd();
  const report = await auditWorkspaceArchitecture(
    repo,
    config,
    root,
    args.domain,
    {
      includeRiskSignals: args.include_risk_signals,
      includeManifestDeps: args.include_manifest_deps,
      detailLevel: args.detail_level,
    },
  );
  const format = args.format ?? "text";
  const outputPayload =
    format === "json" && args.detail_level === "summary"
      ? {
          schema: report.schema,
          status: report.status,
          workspace_revision: report.workspace_revision,
          detected_pattern: report.detected_pattern,
          score: report.score,
          score_breakdown: report.score_breakdown,
          summary: report.summary,
          domain_cycles: report.domain_cycles,
          file_cycles: report.file_cycles,
          refactoring_roadmap_total: report.refactoring_roadmap.length,
          refactoring_roadmap: report.refactoring_roadmap.slice(0, 10),
        }
      : report;
  const text =
    format === "json"
      ? JSON.stringify(outputPayload)
      : formatMapAsText(report as unknown as Record<string, any>);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: outputPayload,
    metadata: {
      schema: report.schema,
      status: report.status,
      workspace_revision: report.workspace_revision,
      format,
    },
  };
}

function handleClassifyFolder(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: Partial<MapToolArgs>,
  workspaceRoot?: string,
) {
  const root =
    workspaceRoot ??
    args.workspace_path ??
    repo.getMeta("workspace_root") ??
    process.cwd();
  const result = classifyWorkspaceFolder(
    repo,
    config,
    {
      path: args.folder_path,
      label: args.label,
      note: args.note,
      remove: args.remove,
    },
    root,
  );
  const payload = {
    schema: NAVIGATION_SCHEMA,
    workspace_root: root,
    ...result,
  };
  const format = args.format ?? "text";
  const text =
    format === "json" ? JSON.stringify(payload) : formatMapAsText(payload);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: payload,
    metadata: {
      schema: NAVIGATION_SCHEMA,
      status: result.status,
      workspace_revision: result.workspace_revision,
      format,
    },
  };
}

export async function handleSyncMap(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: Partial<MapToolArgs>,
  workspaceRoot?: string,
  signal?: AbortSignal,
  pipeline?: IngestionPipeline,
) {
  const root =
    workspaceRoot ??
    args.workspace_path ??
    repo.getMeta("workspace_root") ??
    process.cwd();
  const activePipeline = pipeline ?? new IngestionPipeline(repo, root);
  const metrics = await activePipeline.run(config, {
    verifyContent: args.verify_content ?? true,
    rebuild: args.rebuild ?? false,
    pruneEmpty: args.prune_empty ?? false,
    signal,
  });
  const revision = repo.getWorkspaceRevision();
  const activeCounts =
    typeof repo.getActiveGraphCounts === "function"
      ? repo.getActiveGraphCounts()
      : undefined;
  const payload = {
    schema: NAVIGATION_SCHEMA,
    status: "synced",
    workspace_root: root,
    workspace_revision: revision,
    index_status: {
      sync_state: repo.getMeta("sync_state") ?? "complete",
      sync_needed: repo.getMeta("slices_dirty") === "1",
      workspace_revision: revision,
    },
    ingestion_metrics: metrics,
    ...(activeCounts ? { active_graph_counts: activeCounts } : {}),
  };
  const format = args.format ?? "text";
  const text =
    format === "json" ? JSON.stringify(payload) : formatMapAsText(payload);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: payload,
    metadata: {
      schema: NAVIGATION_SCHEMA,
      status: "synced",
      workspace_revision: revision,
      format,
    },
  };
}

function buildDomainCatalog(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: GetDomainCatalogArgs,
  workspaceRoot?: string,
  runtimeVersion: RuntimeVersionMeta = getCachedRuntimeVersion(),
) {
  const root =
    workspaceRoot ??
    args.workspace_path ??
    repo.getMeta("workspace_root") ??
    process.cwd();
  const navigation = buildNavigation(
    repo,
    {
      ...args,
      detail_level:
        args.detail_level === "summary" ? "compact" : args.detail_level,
    },
    root,
    config,
  );
  if (
    args.include_evidence &&
    (!args.file_filter ||
      !("files" in navigation) ||
      navigation.files.length !== 1 ||
      navigation.accounting.matching_files !== 1)
  ) {
    throw new Error(
      "include_evidence requires file_filter matching exactly one indexed file.",
    );
  }
  const evidence =
    args.include_evidence && "files" in navigation
      ? buildImportRelationships(
          repo.dependencies,
          root,
          navigation.files[0]!.path,
        )
      : [];
  return {
    workspace_root: root,
    ...navigation,
    ...(args.include_capabilities
      ? {
          parser_capabilities: {
            ...getParserCapabilities(args.detail_level === "full"),
            semantic_adapters: SemanticSliceExtractorRegistry.getCapabilities(),
          },
        }
      : {}),
    ...(args.include_evidence
      ? {
          evidence: evidence.slice(0, 20),
          evidence_accounting: {
            total: evidence.length,
            returned: Math.min(20, evidence.length),
            omitted: Math.max(0, evidence.length - 20),
          },
        }
      : {}),
    runtime_version: runtimeVersion,
    ...(runtimeVersion.update_available
      ? {
          update_notice: `Update available: ${runtimeVersion.latest_version}; ${runtimeVersion.upgrade_command}. Reload after updating.`,
        }
      : {}),
  };
}

export function handleGetDomainCatalog(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: GetDomainCatalogArgs,
  workspaceRoot?: string,
) {
  const payload = buildDomainCatalog(repo, config, args, workspaceRoot);
  const format = args.format ?? "text";
  const text =
    format === "json" ? JSON.stringify(payload) : formatMapAsText(payload);
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: payload,
    metadata: { schema: payload.schema, status: payload.status, format },
    runtime_version: payload.runtime_version,
  };
}

export function buildUnindexedCatalog(
  root: string,
  runtimeVersion: RuntimeVersionMeta,
) {
  return {
    schema: NAVIGATION_SCHEMA,
    status: "NOT_INDEXED",
    total_domains: 0,
    runtime_version: runtimeVersion,
    message: `Workspace '${root}' is not initialized. Call septum_map({ action: 'register', domain: '<name>', root: '<path>' }) or run 'septum init'.`,
    suggested_action: {
      tool: "septum_map",
      params: {
        action: "register",
        domain: "core",
        root: "src",
        ingest_now: true,
      },
    },
    next: [
      {
        tool: "septum_map",
        args: {
          action: "register",
          domain: "core",
          root: "src",
          ingest_now: true,
        },
      },
    ],
  };
}

export async function handleRegisterDomain(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: Partial<RegisterDomainArgs>,
  workspaceRoot: string = process.cwd(),
  signal?: AbortSignal,
) {
  const result = await registerDomainPolicy(
    repo,
    config,
    args,
    workspaceRoot,
    signal,
  );
  config.domains[result.domain] = result.config;

  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          {
            status: "success",
            policy_owner: result.policyOwner,
            message: `Domain '${result.domain}' successfully registered in SQLite.${args.ingest_now ? " Initial ingestion completed." : ""}`,
            domain_id: result.domainId,
            domain: result.domain,
            name: result.domain,
            config: result.config,
            ...(result.conflictPending
              ? {
                  index_status: {
                    sync_state: "error",
                    code: "DOMAIN_ROOT_CONFLICT",
                  },
                  next: [
                    "Resolve any remaining duplicate roots, then sync before using indexed facts. Registration success only records this policy change.",
                  ],
                }
              : {}),
            ...(result.ingestionMetrics
              ? { ingestion_metrics: result.ingestionMetrics }
              : {}),
          },
          null,
          2,
        ),
      },
    ],
  };
}

export function handleUnregisterDomain(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  args: Partial<MapToolArgs>,
  workspaceRoot: string = process.cwd(),
) {
  const domainName = (args.domain || args.name || "").trim();
  if (!domainName) {
    throw new Error(
      "Missing required argument: 'domain' (or 'name') is required for action='unregister'.",
    );
  }

  const deleted = repo.deleteDomain(domainName);
  if (!deleted.deleted) {
    throw new Error(`Domain '${domainName}' is not registered in SQLite SSOT.`);
  }

  for (const key of Object.keys(config.domains)) {
    if (key.trim().toLowerCase() === domainName.toLowerCase()) {
      delete config.domains[key];
    }
  }
  repo.setMeta("slices_dirty", "1");
  repo.bumpWorkspaceRevision();
  const revision = repo.getWorkspaceRevision();

  const payload = {
    schema: NAVIGATION_SCHEMA,
    status: "unregistered",
    workspace_root: workspaceRoot,
    domain: domainName,
    removed_files: deleted.removedFiles,
    workspace_revision: revision,
    message: `Domain '${domainName}' unregistered from SQLite SSOT (${deleted.removedFiles} indexed file(s) removed).`,
  };
  const format = args.format ?? "text";
  const text =
    format === "json" ? JSON.stringify(payload) : formatMapAsText(payload);

  return {
    content: [{ type: "text" as const, text }],
    structuredContent: payload,
    metadata: {
      schema: NAVIGATION_SCHEMA,
      status: "unregistered",
      workspace_revision: revision,
      format,
    },
  };
}
