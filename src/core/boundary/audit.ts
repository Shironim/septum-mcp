import {
  buildFileInboundImpact,
  buildImportEvidence,
} from "../resolver/dependency-analysis.ts";
import type { ImportEvidence } from "../resolver/import-evidence.ts";
import {
  isPathContained,
  isSensitiveSourcePath,
} from "../resolver/path-resolver.ts";
import { relative, resolve } from "node:path";
import {
  auditStagedFiles,
  auditWorkingTreeFiles,
} from "../boundary/staged-auditor.ts";
import { ASTParserEngine } from "../parser/tree-sitter.ts";
import { isResolutionInput } from "../resolver/interpretation-inputs.ts";
import { isAccountedResolutionStatus } from "../resolver/import-resolver.ts";
import type { BoundaryEvaluator } from "../boundary/evaluator.ts";
import { ConfigLoader } from "../config/loader.ts";
import { summarizeUncoveredFolders } from "../config/folder-classification.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import type {
  BoundaryViolation,
  ImportRelationship,
} from "../../types/index.ts";
import {
  diffAgainstBoundarySnapshot,
  resolveBoundarySnapshotKey,
  toStoredSnapshotItems,
} from "./snapshot.ts";

export interface BoundaryAuditRequest {
  file_path?: string;
  file_paths?: string[];
  proposed_imports?: string[];
  proposed_imports_supplied?: boolean;
  scope?: "file" | "all" | "staged" | "working_tree" | "domain";
  domain?: string;
  staged?: boolean;
  severity?: "all" | "violations_only";
  snapshot?: "save" | "diff" | "clear";
  force_baseline?: boolean;
}

interface BoundaryAuditPayload {
  status: "approved" | "rejected" | "unknown" | "out_of_scope";
  message: string;
  violations?: BoundaryViolation[];
  unsupported_files?: string[];
  skipped_files?: { path: string; reason: string }[];
  relationships?: ImportRelationship[];
}

/**
 * Produces concise, actionable remediation hints grouped by rule and domain pair.
 */
function buildBoundaryResolutionHints(
  violations: BoundaryViolation[],
  defaultProvenance: string,
): string[] {
  if (violations.length === 0) return [];
  const seen = new Set<string>();
  const hints: string[] = [];
  for (const v of violations) {
    const provenance = v.pre_existing ? "pre-existing" : defaultProvenance;
    const key = `${v.rule}|${v.source_domain}|${v.target_domain}|${provenance}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (v.rule === "forbidden_dependency") {
      hints.push(
        `Remove or invert the import from '${v.source_domain}' to '${v.target_domain}' (${provenance}); '${v.target_domain}' is explicitly forbidden by forbidden_dependencies.`,
      );
    } else if (v.rule === "disallowed_dependency") {
      hints.push(
        `Remove the import from '${v.source_domain}' to '${v.target_domain}' (${provenance}) or add '${v.target_domain}' to '${v.source_domain}.allowed_dependencies' in septum.config.json.`,
      );
    } else if (v.rule === "circular_dependency") {
      hints.push(
        `Break the circular dependency between '${v.source_domain}' and '${v.target_domain}' (${provenance}) by extracting shared contracts or inverting one dependency edge.`,
      );
    } else if (v.rule === "layer_violation") {
      hints.push(
        `Refactor '${v.file}' to respect layer_policy boundaries in '${v.source_domain}' instead of bypassing layers.`,
      );
    } else if (v.rule === "forbidden_layer_import") {
      hints.push(
        `Remove forbidden import '${v.imported_target}' from '${v.file}' or move that infrastructure/transport dependency to an outer adapter layer.`,
      );
    } else if (v.rule === "unmapped_domain") {
      if (v.target_domain === "unmapped") {
        hints.push(
          `Map or move '${v.imported_target}' (${provenance}) into a declared domain via septum_map(action='register'), or remove the unmapped internal import from '${v.file}'.`,
        );
      } else {
        hints.push(
          `Register '${v.file}' under a declared domain via septum_map(action='register') or 'septum init'.`,
        );
      }
    }
    if (hints.length >= 5) break;
  }
  return hints;
}

function incompleteEvidence<T extends BoundaryAuditPayload>(payload: T) {
  return { payload, kind: "incomplete_evidence" as const };
}

function evaluated<T extends BoundaryAuditPayload>(payload: T) {
  return { payload, kind: "evaluated" as const };
}

function summarizeViolations(violations: BoundaryViolation[]) {
  const circularDependencies = violations.filter(
    (v) => v.rule === "circular_dependency",
  );
  const domainBreakdown: Record<string, number> = {};
  for (const v of violations) {
    const pair = `${v.source_domain} -> ${v.target_domain}`;
    domainBreakdown[pair] = (domainBreakdown[pair] || 0) + 1;
  }
  return {
    circular_dependencies_count: circularDependencies.length,
    circular_dependencies: circularDependencies,
    domain_violation_breakdown: domainBreakdown,
  };
}

function buildMissingBaselineResult(
  scope: "all" | "domain" | "staged",
  snapshotKey: string,
  domain?: string,
) {
  const saveScope = scope === "domain" ? "domain" : "all";
  return incompleteEvidence({
    status: "unknown",
    scope,
    ...(domain ? { domain } : {}),
    snapshot_action: "diff",
    snapshot_key: snapshotKey,
    missing_baseline: true,
    next: [
      `Save a baseline snapshot first via septum_boundary(scope='${saveScope}'${domain ? `, domain='${domain}'` : ""}, snapshot='save') or 'septum check --save-baseline'.`,
    ],
    message: `No baseline snapshot found for '${snapshotKey}'. Save a baseline before running a snapshot diff.`,
  });
}

function saveSnapshotAndBuildPayload(params: {
  repo: SeptumRepository;
  snapshotKey: string;
  scope: "all" | "domain";
  domain?: string;
  enforcementMode: string;
  domainCount: number;
  violations: BoundaryViolation[];
  warnings: BoundaryViolation[];
  isPartial: boolean;
  partialReasons: string[];
  extra?: Record<string, unknown>;
}) {
  const storedViolations = toStoredSnapshotItems(params.violations);
  const storedWarnings = toStoredSnapshotItems(params.warnings);
  const saved = params.repo.boundarySnapshots.saveSnapshot({
    snapshot_key: params.snapshotKey,
    scope: params.scope,
    domain: params.domain ?? null,
    workspace_revision: params.repo.getWorkspaceRevision(),
    enforcement_mode: params.enforcementMode,
    is_partial: params.isPartial,
    partial_reasons: params.partialReasons,
    violations: storedViolations,
    warnings: storedWarnings,
  });
  const summary = summarizeViolations(params.violations);
  return evaluated({
    status: "approved",
    scope: params.scope,
    enforcement_mode: params.enforcementMode,
    ...(params.domain ? { domain: params.domain } : {}),
    total_domains_checked: params.domainCount,
    snapshot_action: "save",
    snapshot_saved: true,
    snapshot_key: saved.snapshot_key,
    workspace_revision: saved.workspace_revision,
    created_at: saved.created_at,
    is_partial: saved.is_partial,
    ...(saved.partial_reasons.length > 0
      ? { partial_reasons: saved.partial_reasons }
      : {}),
    total_violations: params.violations.length,
    baseline_violations_count: storedViolations.length,
    baseline_violations: params.violations,
    total_warnings: params.warnings.length,
    baseline_warnings_count: storedWarnings.length,
    ...(params.warnings.length > 0
      ? { baseline_warnings: params.warnings }
      : {}),
    ...summary,
    violations: params.violations,
    ...(params.extra ?? {}),
    message: saved.is_partial
      ? `Saved partial baseline snapshot '${saved.snapshot_key}' with ${storedViolations.length} violation(s) and ${storedWarnings.length} warning(s) (${saved.partial_reasons.join(", ")}).`
      : `Saved baseline snapshot '${saved.snapshot_key}' with ${storedViolations.length} violation(s) and ${storedWarnings.length} warning(s).`,
  });
}

function buildDiffPayload(params: {
  snapshot: NonNullable<
    ReturnType<SeptumRepository["boundarySnapshots"]["getSnapshot"]>
  >;
  scope: "all" | "domain" | "staged" | "working_tree";
  domain?: string;
  enforcementMode: string;
  violations: BoundaryViolation[];
  warnings: BoundaryViolation[];
  includeResolved: boolean;
  incompleteEvidencePresent?: boolean;
  extra?: Record<string, unknown>;
}) {
  const diff = diffAgainstBoundarySnapshot(
    params.violations,
    params.warnings,
    params.snapshot,
    params.includeResolved,
  );
  const newCount = diff.new_violations.length;
  const baselineCount = diff.baseline_violations.length;
  const resolvedCount = diff.resolved_violations?.length ?? 0;
  const newWarnCount = diff.new_warnings.length;
  const baselineWarnCount = diff.baseline_warnings.length;
  const status: "approved" | "rejected" | "unknown" =
    newCount > 0
      ? "rejected"
      : params.incompleteEvidencePresent
        ? "unknown"
        : "approved";

  const resolvedSuffix = params.includeResolved
    ? `, ${resolvedCount} resolved`
    : "";
  const warnSuffix =
    newWarnCount > 0 || baselineWarnCount > 0
      ? ` Warnings: ${newWarnCount} new, ${baselineWarnCount} baseline.`
      : "";
  const message =
    status === "rejected"
      ? `Rejected against baseline '${params.snapshot.snapshot_key}': ${newCount} new violation(s) introduced (${baselineCount} baseline unchanged${resolvedSuffix}).${warnSuffix}`
      : status === "unknown"
        ? `0 new violation(s) detected against baseline '${params.snapshot.snapshot_key}' (${baselineCount} baseline unchanged), but relevant import evidence is incomplete.${warnSuffix}`
        : `Approved against baseline '${params.snapshot.snapshot_key}': 0 new violation(s) (${baselineCount} baseline violation(s) remain as advisory tech debt${resolvedSuffix}).${warnSuffix}`;

  const resolutionHints =
    status === "rejected"
      ? buildBoundaryResolutionHints(
          diff.new_violations,
          "new against baseline",
        )
      : [];

  const payload = {
    status,
    scope: params.scope,
    enforcement_mode: params.enforcementMode,
    ...(params.domain ? { domain: params.domain } : {}),
    snapshot_action: "diff",
    snapshot_key: params.snapshot.snapshot_key,
    baseline_metadata: {
      snapshot_key: params.snapshot.snapshot_key,
      saved_at: params.snapshot.created_at,
      workspace_revision: params.snapshot.workspace_revision,
      enforcement_mode: params.snapshot.enforcement_mode,
      is_partial: params.snapshot.is_partial,
      ...(params.snapshot.partial_reasons.length > 0
        ? { partial_reasons: params.snapshot.partial_reasons }
        : {}),
    },
    ...summarizeViolations(diff.new_violations),
    violations: diff.new_violations,
    total_violations: newCount,
    new_violations: diff.new_violations,
    new_violations_count: newCount,
    baseline_violations: diff.baseline_violations,
    baseline_violations_count: baselineCount,
    ...(diff.resolved_violations !== undefined
      ? {
          resolved_violations: diff.resolved_violations,
          resolved_violations_count: resolvedCount,
        }
      : {}),
    warnings: diff.new_warnings,
    total_warnings: newWarnCount,
    new_warnings: diff.new_warnings,
    new_warnings_count: newWarnCount,
    baseline_warnings: diff.baseline_warnings,
    baseline_warnings_count: baselineWarnCount,
    ...(diff.resolved_warnings !== undefined
      ? {
          resolved_warnings: diff.resolved_warnings,
          resolved_warnings_count: diff.resolved_warnings.length,
        }
      : {}),
    ...(params.extra ?? {}),
    ...(resolutionHints.length > 0
      ? { resolution_hints: resolutionHints }
      : {}),
    message,
  };

  return status === "unknown"
    ? incompleteEvidence(payload)
    : evaluated(payload);
}

export async function evaluateBoundary(
  evaluator: BoundaryEvaluator,
  loadedConfig: ValidatedSeptumConfig,
  args: BoundaryAuditRequest,
  repo: SeptumRepository | undefined,
  root: string,
) {
  // Ingestion retains or discovers domains when file policy does not name any.
  // Use those indexed policies while keeping the explicitly loaded settings.
  const config =
    repo && Object.keys(loadedConfig.domains).length === 0
      ? {
          ...loadedConfig,
          domains: ConfigLoader.loadFromRepository(repo).domains,
        }
      : loadedConfig;
  if (args.domain) {
    const knownDomains = new Set([
      ...Object.keys(config.domains || {}),
      ...(repo?.getAllDomains?.().map((d) => d.name) ?? []),
    ]);
    const domain = [...knownDomains].find(
      (name) => name.toLowerCase() === args.domain!.toLowerCase(),
    );
    if (!domain)
      throw new Error(
        `Unknown boundary domain '${args.domain}'. Choose a registered domain.`,
      );
    args = { ...args, domain };
  }
  const proposedImports = args.proposed_imports ?? [];
  const evaluatedScope = {
    mode: "proposal",
    proposed_imports_supplied: args.proposed_imports_supplied,
    existing_imports_checked: false,
    omissions: [
      "Existing file imports are not certified by proposal approval.",
    ],
  };

  const rawRequestedFiles = [
    ...(Array.isArray(args.file_path)
      ? args.file_path
      : args.file_path
        ? [args.file_path]
        : []),
    ...(args.file_paths || []),
  ];
  const resolvedRoot = resolve(root);
  for (const rawFile of rawRequestedFiles) {
    if (typeof rawFile !== "string" || !rawFile.trim()) continue;
    const trimmed = rawFile.trim();
    const fullPath = resolve(resolvedRoot, trimmed);
    if (!isPathContained(fullPath, resolvedRoot)) {
      return evaluated({
        status: "out_of_scope",
        scope: "file",
        enforcement_mode: config?.settings?.enforcement ?? "strict",
        message: `[out_of_scope] Path '${trimmed}' escapes workspace root.`,
      });
    }
    const relPath = relative(resolvedRoot, fullPath).replace(/\\/g, "/");
    if (isSensitiveSourcePath(relPath)) {
      return evaluated({
        status: "out_of_scope",
        scope: "file",
        enforcement_mode: config?.settings?.enforcement ?? "strict",
        message: `[out_of_scope] Path '${trimmed}' is blocked because it targets sensitive VCS/environment configuration.`,
      });
    }
  }
  const requested = rawRequestedFiles.map((file) =>
    relative(resolvedRoot, resolve(resolvedRoot, file)).replace(/\\/g, "/"),
  );
  const effectiveScope =
    requested.length > 0
      ? "file"
      : (args.scope ??
        (args.staged ? "staged" : args.domain ? "domain" : "all"));
  const snapshotAction = args.snapshot;
  const snapshotScope =
    effectiveScope === "domain"
      ? "domain"
      : effectiveScope === "staged"
        ? "staged"
        : "all";
  const snapshotKey = snapshotAction
    ? resolveBoundarySnapshotKey(snapshotScope, args.domain)
    : undefined;

  if (snapshotAction === "clear") {
    if (!repo || !snapshotKey) {
      return incompleteEvidence({
        status: "unknown",
        scope: effectiveScope,
        ...(args.domain ? { domain: args.domain } : {}),
        message:
          "Cannot clear baseline snapshot without an initialized SQLite repository.",
      });
    }
    const cleared = repo.boundarySnapshots.deleteSnapshot(snapshotKey);
    return evaluated({
      status: "approved",
      scope: effectiveScope,
      ...(args.domain ? { domain: args.domain } : {}),
      snapshot_action: "clear",
      snapshot_key: snapshotKey,
      snapshot_cleared: cleared,
      total_violations: 0,
      violations: [],
      message: cleared
        ? `Cleared baseline snapshot '${snapshotKey}'.`
        : `No baseline snapshot found for '${snapshotKey}'.`,
    });
  }

  const existingSnapshot =
    snapshotAction === "diff" && repo && snapshotKey
      ? repo.boundarySnapshots.getSnapshot(snapshotKey)
      : null;
  if (
    snapshotAction === "diff" &&
    !existingSnapshot &&
    effectiveScope !== "file"
  ) {
    return buildMissingBaselineResult(snapshotScope, snapshotKey!, args.domain);
  }
  const allowPartialSnapshot =
    (snapshotAction === "save" && Boolean(args.force_baseline)) ||
    (snapshotAction === "diff" && Boolean(existingSnapshot?.is_partial));
  const partialReasons: string[] = [];

  const syncState = repo?.getMeta("sync_state");
  const syncError = repo?.getMeta("sync_error");
  if (
    !syncState ||
    syncState === "running" ||
    syncState === "error" ||
    syncState !== "complete" ||
    syncError
  ) {
    return incompleteEvidence({
      status: "unknown",
      scope: effectiveScope,
      ...(args.domain ? { domain: args.domain } : {}),
      sync_state: syncState || "unindexed",
      sync_error: syncError || undefined,
      message:
        "Boundary audit is incomplete because workspace synchronization has not completed.",
    });
  }
  const skipped = JSON.parse(repo?.getMeta("skipped_files") || "[]") as {
    path: string;
    reason: string;
  }[];
  const unsupported = JSON.parse(
    repo?.getMeta("unsupported_files") || "[]",
  ) as string[];
  const relevantUnsupported = unsupported.filter(
    (file) =>
      (!args.domain ||
        evaluator.resolveSourceDomain(file, config) === args.domain) &&
      (requested.length === 0 || requested.includes(file)),
  );
  const relevantSkipped = skipped.filter(
    (file) =>
      (!args.domain ||
        evaluator.resolveSourceDomain(file.path, config) === args.domain) &&
      (requested.length === 0 || requested.includes(file.path)),
  );
  if (
    relevantSkipped.length > 0 &&
    args.scope !== "staged" &&
    args.scope !== "working_tree" &&
    !args.staged
  ) {
    if (!allowPartialSnapshot) {
      return incompleteEvidence({
        status: "unknown",
        scope: effectiveScope,
        ...(args.domain ? { domain: args.domain } : {}),
        skipped_files: relevantSkipped,
        message:
          "Boundary audit is incomplete because source files exceed resource limits.",
      });
    }
    partialReasons.push(`${relevantSkipped.length} skipped file(s)`);
  }
  if (
    relevantUnsupported.length > 0 &&
    args.scope !== "staged" &&
    args.scope !== "working_tree" &&
    !args.staged
  ) {
    if (!allowPartialSnapshot) {
      return incompleteEvidence({
        status: "unknown",
        scope: effectiveScope,
        ...(args.domain ? { domain: args.domain } : {}),
        unsupported_files: relevantUnsupported,
        message:
          "Boundary audit is incomplete because source files have no supported parser.",
      });
    }
    partialReasons.push(`${relevantUnsupported.length} unsupported file(s)`);
  }

  let evidence: ImportEvidence | undefined;
  if (
    args.scope !== "staged" &&
    args.scope !== "working_tree" &&
    !args.staged &&
    repo
  ) {
    const relevant = (file: string) =>
      (!args.domain ||
        evaluator.resolveSourceDomain(file, config) === args.domain) &&
      (requested.length === 0 || requested.includes(file));
    evidence = buildImportEvidence(
      repo.dependencies,
      root,
      undefined,
      repo.getMeta("workspace_root") ? relevant : undefined,
    );
    const staleFiles = evidence.staleFiles;
    const relationships = evidence.relationships.filter((edge) =>
      relevant(edge.source.file),
    );
    const incomplete = relationships.filter(
      (edge) =>
        edge.index_coverage === "partial" ||
        edge.freshness !== "current" ||
        !isAccountedResolutionStatus(edge.resolution.status) ||
        edge.resolution.coverage === "conditional" ||
        edge.target_domains.length > 1,
    );
    const allProposed = requested.flatMap((file) =>
      proposedImports.map((target) =>
        evaluator.getResolver().resolveImport(target, file),
      ),
    );
    const proposed = allProposed.filter(
      (result) =>
        !isAccountedResolutionStatus(result.status) ||
        result.coverage === "conditional",
    );
    if (incomplete.length || proposed.length || staleFiles.length) {
      const knownAudit = evaluator.auditCodebaseWithWarnings(config, evidence);
      const known = knownAudit.violations.filter((violation) =>
        relevant(violation.file),
      );
      known.push(
        ...requested.flatMap((file) =>
          evaluator.evaluate(file, proposedImports, config, evidence),
        ),
      );
      const knownWarnings = knownAudit.warnings.filter((warning) =>
        relevant(warning.file),
      );
      const incompleteReasons = {
        target_not_fully_indexed: incomplete.filter(
          (edge) => edge.index_coverage === "partial",
        ).length,
        stale_source: incomplete.filter((edge) => edge.freshness !== "current")
          .length,
        unresolved_or_unsupported: incomplete.filter(
          (edge) => !isAccountedResolutionStatus(edge.resolution.status),
        ).length,
        conditional_resolution: incomplete.filter(
          (edge) => edge.resolution.coverage === "conditional",
        ).length,
        multiple_domains: incomplete.filter(
          (edge) => edge.target_domains.length > 1,
        ).length,
      };
      const reasonParts = [
        ...partialReasons,
        incompleteReasons.target_not_fully_indexed > 0
          ? `${incompleteReasons.target_not_fully_indexed} target(s) not fully indexed`
          : "",
        incompleteReasons.stale_source > 0
          ? `${incompleteReasons.stale_source} stale source import(s)`
          : "",
        incompleteReasons.unresolved_or_unsupported > 0
          ? `${incompleteReasons.unresolved_or_unsupported} unresolved/unsupported import(s)`
          : "",
        incompleteReasons.conditional_resolution > 0
          ? `${incompleteReasons.conditional_resolution} conditional import(s)`
          : "",
        incompleteReasons.multiple_domains > 0
          ? `${incompleteReasons.multiple_domains} multi-domain target(s)`
          : "",
        proposed.length > 0
          ? `${proposed.length} unresolved/conditional proposed import(s)`
          : "",
        staleFiles.length > 0
          ? `${staleFiles.length} stale indexed file(s)`
          : "",
      ].filter(Boolean);

      const uncoveredFiles = repo
        ? (JSON.parse(repo.getMeta("uncovered_files") || "[]") as string[])
        : [];
      const uncoveredSummary =
        uncoveredFiles.length > 0
          ? summarizeUncoveredFolders(
              uncoveredFiles,
              config.settings.folder_labels ?? {},
            )
          : undefined;
      const unclassifiedFolders = uncoveredSummary?.unclassified_folders ?? [];
      const diagnosticBreakdown = {
        real_violations: known.length,
        unclassified_folders: unclassifiedFolders.length,
        target_not_fully_indexed: incompleteReasons.target_not_fully_indexed,
        unresolved_or_external: incompleteReasons.unresolved_or_unsupported,
        stale_source: incompleteReasons.stale_source,
      };

      const canBypassIncomplete =
        allowPartialSnapshot &&
        staleFiles.length === 0 &&
        proposed.length === 0;
      if (
        snapshotAction === "save" &&
        canBypassIncomplete &&
        snapshotKey &&
        (effectiveScope === "all" || effectiveScope === "domain")
      ) {
        const domainCount = Object.keys(config?.domains || {}).length;
        if (domainCount === 0) {
          return incompleteEvidence({
            status: "unknown",
            scope: effectiveScope,
            ...(args.domain ? { domain: args.domain } : {}),
            message:
              "Cannot save baseline snapshot: no domain policies are available.",
          });
        }
        return saveSnapshotAndBuildPayload({
          repo,
          snapshotKey,
          scope: effectiveScope,
          domain: args.domain,
          enforcementMode: config?.settings?.enforcement ?? "strict",
          domainCount,
          violations: known,
          warnings: knownWarnings,
          isPartial: true,
          partialReasons: reasonParts,
          extra: {
            real_violations_count: known.length,
            incomplete_reasons: incompleteReasons,
            diagnostic_breakdown: diagnosticBreakdown,
            ...(unclassifiedFolders.length > 0
              ? { unclassified_folders: unclassifiedFolders }
              : {}),
            relationships: incomplete.slice(0, 10),
            diagnostic_accounting: {
              total: incomplete.length,
              returned: Math.min(10, incomplete.length),
              omitted: Math.max(0, incomplete.length - 10),
            },
          },
        });
      }

      if (
        snapshotAction === "diff" &&
        existingSnapshot &&
        (effectiveScope === "all" || effectiveScope === "domain")
      ) {
        const incompleteBlocking = !canBypassIncomplete;
        return buildDiffPayload({
          snapshot: existingSnapshot,
          scope: effectiveScope,
          domain: args.domain,
          enforcementMode: config?.settings?.enforcement ?? "strict",
          violations: known,
          warnings: knownWarnings,
          includeResolved: false,
          incompleteEvidencePresent: incompleteBlocking,
          extra: {
            total_domains_checked: Object.keys(config?.domains || {}).length,
            real_violations_count: known.length,
            is_partial: true,
            partial_reasons: reasonParts,
            incomplete_reasons: incompleteReasons,
            diagnostic_breakdown: diagnosticBreakdown,
            ...(unclassifiedFolders.length > 0
              ? { unclassified_folders: unclassifiedFolders }
              : {}),
            relationships: incomplete.slice(0, 10),
            diagnostic_accounting: {
              total: incomplete.length,
              returned: Math.min(10, incomplete.length),
              omitted: Math.max(0, incomplete.length - 10),
            },
            stale_files: staleFiles,
          },
        });
      }

      const reasonSummary =
        reasonParts.length > 0
          ? reasonParts.join(", ")
          : "incomplete import evidence";
      const message =
        known.length > 0
          ? `${known.length} boundary violation(s) detected, and relevant import evidence is incomplete (${reasonSummary}).`
          : `0 real domain-boundary violations detected; boundary approval is unknown because relevant import evidence is incomplete (${reasonSummary}).`;
      const nextHints = [
        ...unclassifiedFolders
          .slice(0, 3)
          .map(
            (folder) =>
              `Register '${folder.path}' as a domain via septum_map(action='register') or classify it with 'septum classify ${folder.path} <label>'.`,
          ),
        ...(snapshotAction === "save" && staleFiles.length === 0
          ? [
              "Pass force_baseline: true ('septum check --save-baseline --force') to save known violations as a partial baseline snapshot despite incomplete resolution.",
            ]
          : []),
        "Inspect the listed source imports; register/index uncovered target roots or narrow scope to a file/domain. Unknown is not approval.",
      ];
      const resolutionHints =
        known.length > 0
          ? buildBoundaryResolutionHints(known, "workspace")
          : [];
      return incompleteEvidence({
        status: known.length ? "rejected" : "unknown",
        scope: effectiveScope,
        enforcement_mode: config?.settings?.enforcement ?? "warn",
        ...(args.domain ? { domain: args.domain } : {}),
        ...(snapshotAction === "save"
          ? { snapshot_action: "save", snapshot_saved: false }
          : {}),
        violations: known,
        total_violations: known.length,
        real_violations_count: known.length,
        circular_dependencies: known.filter(
          (v) => v.rule === "circular_dependency",
        ),
        circular_dependencies_count: known.filter(
          (v) => v.rule === "circular_dependency",
        ).length,
        relationships: incomplete.slice(0, 10),
        proposed_resolutions: allProposed,
        diagnostic_accounting: {
          total: incomplete.length,
          returned: Math.min(10, incomplete.length),
          omitted: Math.max(0, incomplete.length - 10),
        },
        incomplete_reasons: incompleteReasons,
        diagnostic_breakdown: diagnosticBreakdown,
        ...(unclassifiedFolders.length > 0
          ? { unclassified_folders: unclassifiedFolders }
          : {}),
        ...(resolutionHints.length > 0
          ? { resolution_hints: resolutionHints }
          : {}),
        next: nextHints,
        stale_files: staleFiles,
        message,
      });
    }
  }

  const filesToCheck: string[] = [];
  if (
    args.file_paths &&
    Array.isArray(args.file_paths) &&
    args.file_paths.length > 0
  ) {
    filesToCheck.push(...args.file_paths);
  } else if (args.file_path) {
    if (Array.isArray(args.file_path)) {
      filesToCheck.push(...args.file_path);
    } else if (
      typeof args.file_path === "string" &&
      args.file_path.trim().length > 0
    ) {
      filesToCheck.push(args.file_path.trim());
    }
  }

  // Repo-wide, domain-scoped, or git-staged boundary audit when neither file_path nor file_paths is provided
  if (filesToCheck.length === 0) {
    const effectiveScope =
      args.scope ?? (args.staged ? "staged" : args.domain ? "domain" : "all");

    if (effectiveScope === "staged") {
      const {
        files: stagedFiles,
        violations: stagedViolations,
        resolution_issues: resolutionIssues,
        background_resolution_issues_count: backgroundResolutionIssuesCount,
      } = await auditStagedFiles(evaluator, config, root, repo);
      const enforcementMode = config?.settings?.enforcement ?? "strict";

      if (stagedFiles.length === 0 && stagedViolations.length === 0) {
        return evaluated({
          status: "approved",
          scope: "staged",
          enforcement_mode: enforcementMode,
          total_checked: 0,
          total_violations: 0,
          circular_dependencies_count: 0,
          circular_dependencies: [],
          domain_violation_breakdown: {},
          violations: [],
          message: "No git staged files found. Boundary check passed.",
        });
      }

      const filteredViolations = args.domain
        ? stagedViolations.filter(
            (v) =>
              v.source_domain.toLowerCase() === args.domain!.toLowerCase() ||
              v.target_domain.toLowerCase() === args.domain!.toLowerCase(),
          )
        : stagedViolations;

      const hasViolations = filteredViolations.length > 0;
      const stagedSourceFiles = stagedFiles.filter((f) =>
        ASTParserEngine.isSourceFile(f),
      );
      const stagedManifestFiles = stagedFiles.filter(
        (f) => !ASTParserEngine.isSourceFile(f) && isResolutionInput(f),
      );
      const noSourceStaged = stagedSourceFiles.length === 0;
      if (snapshotAction === "diff" && existingSnapshot) {
        return buildDiffPayload({
          snapshot: existingSnapshot,
          scope: "staged",
          domain: args.domain,
          enforcementMode,
          violations: filteredViolations,
          warnings: [],
          includeResolved: false,
          incompleteEvidencePresent:
            resolutionIssues.length > 0 && !existingSnapshot.is_partial,
          extra: {
            total_checked: stagedFiles.length,
            resolution_issues: resolutionIssues,
            ...(backgroundResolutionIssuesCount > 0
              ? {
                  background_resolution_issues_count:
                    backgroundResolutionIssuesCount,
                }
              : {}),
          },
        });
      }
      const stagedMessage =
        resolutionIssues.length && !hasViolations
          ? noSourceStaged && stagedManifestFiles.length > 0
            ? `No source files staged (config/manifest changed: ${stagedManifestFiles.join(", ")}); workspace import resolution is incomplete (${resolutionIssues.length} issue(s)); approval is unknown.`
            : "Staged import resolution is incomplete; approval is unknown."
          : hasViolations
            ? `${filteredViolations.length} boundary violation(s) detected across ${stagedFiles.length} staged file(s).`
            : noSourceStaged && stagedManifestFiles.length === 0
              ? `No source files staged (${stagedFiles.length} non-source file(s)); boundary check skipped.`
              : `All ${stagedFiles.length} staged file(s) approved. No boundary violations detected.`;

      const resolutionHints = hasViolations
        ? buildBoundaryResolutionHints(filteredViolations, "new (staged)")
        : [];
      return evaluated({
        status: hasViolations
          ? "rejected"
          : resolutionIssues.length
            ? "unknown"
            : "approved",
        resolution_issues: resolutionIssues.slice(0, 50),
        ...(resolutionIssues.length > 50
          ? { resolution_issues_total: resolutionIssues.length }
          : {}),
        ...(backgroundResolutionIssuesCount > 0
          ? {
              background_resolution_issues_count:
                backgroundResolutionIssuesCount,
            }
          : {}),
        scope: "staged",
        enforcement_mode: enforcementMode,
        total_checked: stagedFiles.length,
        total_violations: filteredViolations.length,
        ...summarizeViolations(filteredViolations),
        violations: filteredViolations,
        ...(resolutionHints.length > 0
          ? { resolution_hints: resolutionHints }
          : {}),
        message: stagedMessage,
      });
    }

    if (effectiveScope === "working_tree") {
      const {
        files: changedFiles,
        violations: workingViolations,
        warnings: workingWarnings,
        resolution_issues: resolutionIssues,
      } = await auditWorkingTreeFiles(evaluator, config, root, repo);
      const enforcementMode = config?.settings?.enforcement ?? "strict";

      if (changedFiles.length === 0) {
        return evaluated({
          status: "approved",
          scope: "working_tree",
          enforcement_mode: enforcementMode,
          total_checked: 0,
          total_violations: 0,
          total_warnings: 0,
          circular_dependencies_count: 0,
          circular_dependencies: [],
          domain_violation_breakdown: {},
          violations: [],
          message:
            "No modified or untracked files found in working tree. Boundary check passed.",
        });
      }

      const filteredViolations = args.domain
        ? workingViolations.filter(
            (v) =>
              v.source_domain.toLowerCase() === args.domain!.toLowerCase() ||
              v.target_domain.toLowerCase() === args.domain!.toLowerCase(),
          )
        : workingViolations;
      const filteredWarnings = args.domain
        ? workingWarnings.filter(
            (w) =>
              w.source_domain.toLowerCase() === args.domain!.toLowerCase() ||
              w.target_domain.toLowerCase() === args.domain!.toLowerCase(),
          )
        : workingWarnings;
      const suppressWarnings = args.severity === "violations_only";
      const hasViolations = filteredViolations.length > 0;
      const hasWarnings = filteredWarnings.length > 0;
      if (snapshotAction === "diff" && existingSnapshot) {
        return buildDiffPayload({
          snapshot: existingSnapshot,
          scope: "working_tree",
          domain: args.domain,
          enforcementMode,
          violations: filteredViolations,
          warnings: suppressWarnings ? [] : filteredWarnings,
          includeResolved: false,
          incompleteEvidencePresent:
            resolutionIssues.length > 0 && !existingSnapshot.is_partial,
          extra: {
            total_checked: changedFiles.length,
            changed_files: changedFiles.slice(0, 50),
            ...(changedFiles.length > 50
              ? { changed_files_truncated: true }
              : {}),
            ...(hasWarnings && suppressWarnings
              ? { warnings_omitted_count: filteredWarnings.length }
              : {}),
            resolution_issues: resolutionIssues.slice(0, 50),
            ...(resolutionIssues.length > 50
              ? { resolution_issues_total: resolutionIssues.length }
              : {}),
          },
        });
      }
      const workingSourceFiles = changedFiles.filter((f) =>
        ASTParserEngine.isSourceFile(f),
      );
      const noSourceChanged = workingSourceFiles.length === 0;

      const workingMessage =
        resolutionIssues.length && !hasViolations
          ? "Working-tree import resolution is incomplete; approval is unknown."
          : hasViolations
            ? `${filteredViolations.length} boundary violation(s) detected across ${changedFiles.length} working-tree file(s).`
            : noSourceChanged
              ? `No source files changed in working tree (${changedFiles.length} non-source file(s)); boundary check skipped.`
              : hasWarnings
                ? `0 blocking violations across ${changedFiles.length} working-tree file(s) (${filteredWarnings.length} warning(s) in 'warn' mode).`
                : `All ${changedFiles.length} working-tree file(s) approved. No boundary violations detected.`;

      const resolutionHints = hasViolations
        ? buildBoundaryResolutionHints(filteredViolations, "new (working tree)")
        : [];
      return evaluated({
        status: hasViolations
          ? "rejected"
          : resolutionIssues.length
            ? "unknown"
            : "approved",
        scope: "working_tree",
        enforcement_mode: enforcementMode,
        total_checked: changedFiles.length,
        changed_files: changedFiles.slice(0, 50),
        ...(changedFiles.length > 50 ? { changed_files_truncated: true } : {}),
        total_violations: filteredViolations.length,
        total_warnings: filteredWarnings.length,
        ...(hasWarnings && !suppressWarnings
          ? { warnings: filteredWarnings }
          : {}),
        ...(hasWarnings && suppressWarnings
          ? { warnings_omitted_count: filteredWarnings.length }
          : {}),
        resolution_issues: resolutionIssues.slice(0, 50),
        ...(resolutionIssues.length > 50
          ? { resolution_issues_total: resolutionIssues.length }
          : {}),
        ...summarizeViolations(filteredViolations),
        violations: filteredViolations,
        ...(resolutionHints.length > 0
          ? { resolution_hints: resolutionHints }
          : {}),
        message: workingMessage,
      });
    }

    // Scope: "all" or "domain"
    const auditResult = evaluator.auditCodebaseWithWarnings(config, evidence);
    let violations = auditResult.violations;
    let warnings = auditResult.warnings;
    if (args.domain) {
      const targetDom = args.domain.toLowerCase();
      violations = violations.filter(
        (v) =>
          v.source_domain.toLowerCase() === targetDom ||
          v.target_domain.toLowerCase() === targetDom,
      );
      warnings = warnings.filter(
        (w) =>
          w.source_domain.toLowerCase() === targetDom ||
          w.target_domain.toLowerCase() === targetDom,
      );
    }

    const summary = summarizeViolations(violations);
    const hasViolations = violations.length > 0;
    const hasWarnings = warnings.length > 0;
    const domainCount = Object.keys(config?.domains || {}).length;
    const allIndexedFiles = repo ? repo.getAllFiles() : [];
    const emptyScopedDomain = Boolean(
      args.domain &&
      repo &&
      !allIndexedFiles.some(
        (file) =>
          evaluator.resolveSourceDomain(file.path, config) === args.domain,
      ),
    );
    const emptyWorkspace = Boolean(repo && allIndexedFiles.length === 0);
    const uncoveredFiles: string[] =
      !args.domain && repo
        ? JSON.parse(repo.getMeta("uncovered_files") || "[]")
        : [];
    const unclassifiedCount = !args.domain
      ? summarizeUncoveredFolders(
          uncoveredFiles,
          config.settings.folder_labels ?? {},
        ).unclassified_file_count
      : 0;
    const hasUncoveredWorkspaceFiles = !args.domain && unclassifiedCount > 0;

    if (snapshotAction === "save" && repo && snapshotKey) {
      if (emptyScopedDomain || emptyWorkspace || domainCount === 0) {
        return incompleteEvidence({
          status: "unknown",
          scope: args.domain ? "domain" : "all",
          ...(args.domain ? { domain: args.domain } : {}),
          message: emptyScopedDomain
            ? `Cannot save baseline snapshot: domain '${args.domain}' has 0 indexed files.`
            : emptyWorkspace
              ? "Cannot save baseline snapshot: 0 source files are indexed across the workspace."
              : "Cannot save baseline snapshot: no domain policies are available.",
        });
      }
      return saveSnapshotAndBuildPayload({
        repo,
        snapshotKey,
        scope: args.domain ? "domain" : "all",
        domain: args.domain,
        enforcementMode: config?.settings?.enforcement ?? "strict",
        domainCount,
        violations,
        warnings,
        isPartial: partialReasons.length > 0,
        partialReasons,
        extra: {
          ...(hasUncoveredWorkspaceFiles
            ? { uncovered_files_count: unclassifiedCount }
            : {}),
        },
      });
    }

    if (snapshotAction === "diff" && existingSnapshot) {
      if (emptyScopedDomain || emptyWorkspace || domainCount === 0) {
        return incompleteEvidence({
          status: "unknown",
          scope: args.domain ? "domain" : "all",
          ...(args.domain ? { domain: args.domain } : {}),
          message:
            "Cannot diff against baseline snapshot because indexed workspace/domain data is empty.",
        });
      }
      return buildDiffPayload({
        snapshot: existingSnapshot,
        scope: args.domain ? "domain" : "all",
        domain: args.domain,
        enforcementMode: config?.settings?.enforcement ?? "strict",
        violations,
        warnings,
        includeResolved: true,
        extra: {
          total_domains_checked: domainCount,
          ...(hasUncoveredWorkspaceFiles
            ? { uncovered_files_count: unclassifiedCount }
            : {}),
        },
      });
    }

    const suppressWarnings = args.severity === "violations_only";
    const resolutionHints = hasViolations
      ? buildBoundaryResolutionHints(violations, "indexed codebase")
      : [];
    return evaluated({
      status: hasViolations
        ? "rejected"
        : emptyScopedDomain || emptyWorkspace || domainCount === 0
          ? "unknown"
          : "approved",
      scope: args.domain ? "domain" : "all",
      enforcement_mode: config?.settings?.enforcement ?? "strict",
      ...(args.domain ? { domain: args.domain } : {}),
      total_domains_checked: domainCount,
      total_violations: violations.length,
      total_warnings: warnings.length,
      ...summary,
      violations,
      ...(resolutionHints.length > 0
        ? { resolution_hints: resolutionHints }
        : {}),
      ...(hasWarnings && !suppressWarnings ? { warnings } : {}),
      ...(hasWarnings && suppressWarnings
        ? { warnings_omitted_count: warnings.length }
        : {}),
      ...(hasUncoveredWorkspaceFiles
        ? { uncovered_files_count: unclassifiedCount }
        : {}),
      message: hasViolations
        ? `${violations.length} boundary violation(s) (${summary.circular_dependencies_count} circular) detected${
            args.domain ? ` in domain '${args.domain}'` : " across codebase"
          }.${hasWarnings ? ` Also ${warnings.length} unlisted dependency warning(s) in 'warn' mode.` : ""}`
        : emptyScopedDomain
          ? `Boundary check is incomplete: domain '${args.domain}' has 0 indexed files (it may be unindexed or shadowed by a parent domain).`
          : emptyWorkspace
            ? "Boundary check is incomplete: 0 source files are indexed across the workspace; an empty graph cannot prove boundary approval."
            : domainCount === 0
              ? "Boundary check is incomplete: no domain policies are available. Initialize or register domains before auditing."
              : hasWarnings
                ? `No blocking boundary violations detected${
                    args.domain ? ` for domain '${args.domain}'` : ""
                  }, but ${warnings.length} unlisted dependency warning(s) were found under 'warn' enforcement.`
                : hasUncoveredWorkspaceFiles
                  ? `All registered domain boundaries are clean across ${allIndexedFiles.length} indexed file(s) (${unclassifiedCount} unclassified file(s) outside registered domains were not audited).`
                  : `All domain boundaries are clean${
                      args.domain ? ` for domain '${args.domain}'` : ""
                    }. Zero cross-domain leaks or circular dependencies detected.`,
    });
  }

  const enforcementMode = config?.settings?.enforcement ?? "strict";

  // Multi-file batch evaluation
  if (filesToCheck.length > 1) {
    const results = filesToCheck.map((filePath) => {
      const violations = evaluator.evaluate(
        filePath,
        proposedImports,
        config,
        evidence,
      );
      const newViolations = violations.filter((v) => !v.pre_existing);
      const preExistingViolations = violations.filter((v) => v.pre_existing);
      const impact = repo
        ? buildFileInboundImpact(
            repo.dependencies,
            filePath,
            evidence?.relationships,
          )
        : undefined;
      return {
        file: filePath,
        evaluated_scope: evaluatedScope,
        status: newViolations.length > 0 ? "rejected" : "approved",
        total_violations: newViolations.length,
        violations: newViolations,
        ...(preExistingViolations.length > 0
          ? {
              pre_existing_violations: preExistingViolations,
              pre_existing_violations_count: preExistingViolations.length,
            }
          : {}),
        impact_summary: impact
          ? {
              direct_dependents: impact.direct_dependents_count,
              top_consumers: impact.top_consumers,
              symbols_count: impact.symbols_count,
              risk_level: impact.risk_level,
            }
          : undefined,
      };
    });

    const totalViolations = results.reduce(
      (acc, r) => acc + r.violations.length,
      0,
    );
    const hasViolations = totalViolations > 0;

    const allBatchViolations = results.flatMap((r) => r.violations);
    const allPreExisting = results.flatMap(
      (r) => r.pre_existing_violations ?? [],
    );
    const resolutionHints = hasViolations
      ? buildBoundaryResolutionHints(allBatchViolations, "proposed")
      : [];
    return evaluated({
      status: hasViolations ? "rejected" : "approved",
      scope: "file",
      enforcement_mode: enforcementMode,
      total_checked: filesToCheck.length,
      total_violations: totalViolations,
      violations: allBatchViolations,
      ...(allPreExisting.length > 0
        ? {
            pre_existing_violations: allPreExisting,
            pre_existing_violations_count: allPreExisting.length,
          }
        : {}),
      ...(resolutionHints.length > 0
        ? { resolution_hints: resolutionHints }
        : {}),
      results,
      message: hasViolations
        ? `${totalViolations} boundary violation(s) detected across ${filesToCheck.length} file(s).`
        : Object.keys(config?.domains || {}).length === 0
          ? `All ${filesToCheck.length} file(s) approved. [Septum Notice: Domain catalog is currently unindexed. Run septum_map({action:'register', domain:'<name>', root:'<path>'}) to initialize bounded contexts.]`
          : `All ${filesToCheck.length} file(s) approved. No boundary violations detected.`,
    });
  }

  // Single file evaluation
  const singleFile = filesToCheck[0];
  if (singleFile === undefined) {
    throw new Error("Expected at least one file to evaluate");
  }
  const violations = evaluator.evaluate(
    singleFile,
    proposedImports,
    config,
    evidence,
  );
  const impact = repo
    ? buildFileInboundImpact(
        repo.dependencies,
        singleFile,
        evidence?.relationships,
      )
    : undefined;
  const impactSummary = impact
    ? {
        direct_dependents: impact.direct_dependents_count,
        top_consumers: impact.top_consumers,
        symbols_count: impact.symbols_count,
        risk_level: impact.risk_level,
      }
    : undefined;

  const newViolations = violations.filter((v) => !v.pre_existing);
  const preExistingViolations = violations.filter((v) => v.pre_existing);

  if (newViolations.length > 0) {
    const resolutionHints = buildBoundaryResolutionHints(
      newViolations,
      "proposed",
    );
    return evaluated({
      status: "rejected",
      scope: "file",
      enforcement_mode: enforcementMode,
      file: singleFile,
      evaluated_scope: evaluatedScope,
      total_violations: newViolations.length,
      violations_count: newViolations.length,
      violations: newViolations,
      ...(resolutionHints.length > 0
        ? { resolution_hints: resolutionHints }
        : {}),
      ...(preExistingViolations.length > 0
        ? { pre_existing_violations: preExistingViolations }
        : {}),
      impact_summary: impactSummary,
      message:
        Object.keys(config?.domains || {}).length === 0
          ? "Boundary integrity check failed: Domain catalog is currently unindexed. Run septum_map({action:'register', domain:'<name>', root:'<path>'}) to initialize bounded contexts."
          : newViolations.some((v) => v.rule === "unmapped_domain")
            ? newViolations.some((v) => v.source_domain === "unmapped")
              ? "Boundary integrity check failed: File does not belong to any declared bounded context."
              : "Boundary integrity check failed: Proposed import targets a file outside any declared bounded context."
            : "Boundary violation detected. Proposed imports violate bounded context architecture.",
    });
  }

  return evaluated({
    status: "approved",
    scope: "file",
    enforcement_mode: enforcementMode,
    file: singleFile,
    evaluated_scope: evaluatedScope,
    total_violations: 0,
    violations: [],
    ...(preExistingViolations.length > 0
      ? {
          pre_existing_violations: preExistingViolations,
          pre_existing_violations_count: preExistingViolations.length,
        }
      : {}),
    impact_summary: impactSummary,
    message:
      preExistingViolations.length > 0
        ? `Approved. Proposed imports do not introduce new boundary violations (${preExistingViolations.length} pre-existing circular dependencies noted in codebase).`
        : Object.keys(config?.domains || {}).length === 0
          ? "No boundary violations detected. [Septum Notice: Domain catalog is currently unindexed. Run septum_map({action:'register', domain:'<name>', root:'<path>'}) to initialize bounded contexts.]"
          : enforcementMode === "warn"
            ? "Approved under 'warn' enforcement (unlisted allowed_dependencies are not blocked; only explicit forbidden_dependencies are rejected)."
            : impact && impact.direct_dependents_count > 0
              ? `No boundary violations detected. Caution: ${impact.direct_dependents_count} dependent file(s) consume this file.`
              : "Proposal approved. Existing file imports were not audited.",
  });
}
