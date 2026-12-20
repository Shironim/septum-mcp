import { BoundaryEvaluator } from "../boundary/evaluator.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import { buildNavigation } from "../discovery/navigation.ts";
import { ModuleResolver } from "../resolver/module-resolver.ts";
import {
  analyzeDipCompliance,
  type DipAuditSummary,
  type DipBindingFinding,
} from "./dip-analyzer.ts";
import {
  auditConcernPlacement,
  type ConcernAuditSummary,
} from "./concern-auditor.ts";
import {
  analyzeFileCohesion,
  type CohesionAuditSummary,
} from "./cohesion-analyzer.ts";
import { detectLaravelProject } from "./framework-presets.ts";
import {
  analyzeDomainStability,
  type StabilityAuditSummary,
} from "./stability-analyzer.ts";
import {
  analyzeContractEncapsulation,
  type ContractAuditSummary,
} from "./contract-analyzer.ts";
import {
  analyzeBlastRadiusAndGravity,
  type BlastRadiusAuditSummary,
} from "./blast-radius-analyzer.ts";
import {
  analyzeDeadExportsAndBoundaryDrift,
  type HygieneAuditSummary,
} from "./hygiene-analyzer.ts";
import {
  analyzeRiskSignals,
  type RiskSignalsSummary,
} from "./risk-signal-analyzer.ts";
import { AuditFileCache } from "./audit-cache.ts";
import { buildImportEvidence } from "../resolver/dependency-analysis.ts";
import type {
  CycleReportItem,
  FileCouplingMetric,
} from "../resolver/graph-analysis.ts";

interface RefactoringStep {
  phase: 1 | 2 | 3 | 4;
  category:
    | "cycle"
    | "composition_root"
    | "infra_leak"
    | "layer_violation"
    | "dip_decoupling"
    | "concern_placement"
    | "mixed_responsibility"
    | "sdp_violation"
    | "leaky_signature"
    | "deep_import"
    | "over_exposed_surface"
    | "gravity_well"
    | "low_cohesion_class"
    | "dead_export"
    | "boundary_drift"
    | "coarse_domain"
    | "unused_dependency"
    | "redundant_heavy_call";
  priority: number;
  target: string;
  action: string;
}

export interface ScoreBreakdownItem {
  metric:
    | "domain_cycles"
    | "file_cycles"
    | "cross_domain_violations"
    | "layer_violations"
    | "concern_violations"
    | "cohesion"
    | "sdp_violations"
    | "contract_encapsulation"
    | "gravity_wells"
    | "hygiene"
    | "dip_coupling";
  count: number;
  penalty: number;
  cap: number;
}

export interface ArchitectureAuditReport {
  schema: "septum.architecture_audit.v1";
  status: "success" | "NOT_INDEXED";
  workspace_revision: number;
  detected_pattern: string;
  score: number;
  score_breakdown: ScoreBreakdownItem[];
  coverage: string;
  unclassified_folders: number;
  summary: {
    total_domains: number;
    composition_roots: string[];
    cross_domain_violations: number;
    layer_violations: number;
    forbidden_layer_imports: number;
    concern_violations: number;
    mixed_responsibility_files: number;
    low_cohesion_classes: number;
    sdp_violations: number;
    zone_of_pain_domains: number;
    coarse_domains: number;
    leaky_signatures: number;
    deep_imports: number;
    over_exposed_domains: number;
    high_blast_radius_files: number;
    gravity_well_domains: number;
    dead_exports: number;
    boundary_drift: number;
    unused_manifest_dependencies: number;
    repeated_heavy_calls: number;
    domain_cycles: number;
    file_cycles: number;
    dip_compliance_ratio: number;
    interface_bindings: number;
    concrete_bindings: number;
  };
  dip_analysis: DipAuditSummary;
  concern_audit?: ConcernAuditSummary;
  cohesion_audit: CohesionAuditSummary;
  stability_audit: StabilityAuditSummary;
  contract_audit: ContractAuditSummary;
  blast_radius_audit: BlastRadiusAuditSummary;
  hygiene_audit: HygieneAuditSummary;
  risk_signals?: RiskSignalsSummary;
  coupling_summary?: {
    top_hubs: FileCouplingMetric[];
    leaf_candidates: FileCouplingMetric[];
  };
  domain_cycles: CycleReportItem[];
  file_cycles: CycleReportItem[];
  refactoring_roadmap: RefactoringStep[];
}

/**
 * Audit workspace architecture across macro boundaries, intra-domain layers,
 * coupling metrics, cycle cuts, and Go/TypeScript DIP bindings.
 */
export async function auditWorkspaceArchitecture(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  projectRoot: string,
  domainFilter?: string,
  options?: {
    includeRiskSignals?: boolean;
    includeManifestDeps?: boolean;
    detailLevel?: "summary" | "compact" | "full";
    roadmapLimit?: number;
  },
): Promise<ArchitectureAuditReport> {
  const rawNav = buildNavigation(
    repo,
    {
      include_analysis: true,
      ...(domainFilter ? { domain: domainFilter } : {}),
    },
    projectRoot,
    config,
  );
  const nav = "domains" in rawNav ? rawNav : null;

  const allFiles = repo.getNavigationFiles();
  const scopedFiles = domainFilter
    ? allFiles.filter(
        (f) => f.domain.toLowerCase() === domainFilter.toLowerCase(),
      )
    : allFiles;

  const sharedEvidence = buildImportEvidence(repo.dependencies, projectRoot);
  const evaluator = new BoundaryEvaluator(
    repo,
    new ModuleResolver(projectRoot, repo),
  );
  const auditResult = evaluator.auditCodebaseWithWarnings(
    config,
    sharedEvidence,
  );
  const violations = domainFilter
    ? auditResult.violations.filter(
        (v) =>
          v.source_domain.toLowerCase() === domainFilter.toLowerCase() ||
          v.target_domain.toLowerCase() === domainFilter.toLowerCase(),
      )
    : auditResult.violations;

  const crossDomainViolations = violations.filter(
    (v) =>
      v.rule === "forbidden_dependency" ||
      v.rule === "disallowed_dependency" ||
      v.rule === "unmapped_domain",
  );
  const layerViolations = violations.filter(
    (v) => v.rule === "layer_violation",
  );
  const forbiddenLayerImports = violations.filter(
    (v) => v.rule === "forbidden_layer_import",
  );

  const cache = new AuditFileCache();
  let dipAnalysis: DipAuditSummary;
  let concernAudit: ConcernAuditSummary;
  let cohesionAudit: CohesionAuditSummary;
  let stabilityAudit: StabilityAuditSummary;
  let contractAudit: ContractAuditSummary;
  let blastRadiusAudit: BlastRadiusAuditSummary;
  let hygieneAudit: HygieneAuditSummary;
  let riskSignals: RiskSignalsSummary | undefined;
  try {
    dipAnalysis = await analyzeDipCompliance(
      repo,
      config,
      projectRoot,
      scopedFiles,
      cache,
    );
    concernAudit = auditConcernPlacement(
      config,
      projectRoot,
      scopedFiles,
      cache,
    );
    cohesionAudit = await analyzeFileCohesion(
      repo,
      config,
      projectRoot,
      scopedFiles,
      cache,
    );
    const isLaravel = detectLaravelProject(projectRoot);
    stabilityAudit = analyzeDomainStability(
      repo,
      config,
      allFiles,
      nav?.dependencies ?? [],
      { isLaravel },
    );
    contractAudit = analyzeContractEncapsulation(
      repo,
      config,
      projectRoot,
      scopedFiles,
      sharedEvidence,
      cache,
    );
    blastRadiusAudit = analyzeBlastRadiusAndGravity(
      repo,
      config,
      projectRoot,
      allFiles,
      scopedFiles,
      nav?.dependencies ?? [],
      sharedEvidence,
    );
    const deadExportsLimit =
      options?.detailLevel === "full"
        ? undefined
        : options?.detailLevel === "summary"
          ? 10
          : 25;
    hygieneAudit = await analyzeDeadExportsAndBoundaryDrift(
      repo,
      config,
      projectRoot,
      allFiles,
      scopedFiles,
      cache,
      sharedEvidence,
      {
        includeManifestDeps: options?.includeManifestDeps,
        deadExportsLimit,
      },
    );
    if (options?.includeRiskSignals) {
      riskSignals = analyzeRiskSignals(
        config,
        projectRoot,
        scopedFiles,
        sharedEvidence,
        cache,
      );
    }
  } finally {
    cache.dispose();
  }
  const zoneOfPainDomains = stabilityAudit.domains.filter(
    (d) => d.zone === "zone_of_pain",
  );
  const domainCycles = nav?.analysis?.domain_cycles ?? [];
  const fileCycles = nav?.analysis?.file_cycles ?? [];

  // Objective scoring (100 baseline with bounded, density-normalized deductions for large repos)
  const totalScopedFiles = Math.max(1, scopedFiles.length);
  const cohesionIssueCount =
    cohesionAudit.mixed_responsibility_count +
    cohesionAudit.low_cohesion_classes;
  const cohesionDeduction = Math.min(
    10,
    Math.min(
      cohesionIssueCount * 2,
      Math.round((cohesionIssueCount / Math.max(50, totalScopedFiles)) * 100),
    ),
  );
  const deadExportPenalty = Math.min(
    6,
    Math.round(
      (hygieneAudit.dead_exports_count / Math.max(30, totalScopedFiles)) * 10,
    ),
  );
  const hygieneDeduction = Math.min(
    10,
    hygieneAudit.boundary_drift_count * 2 + deadExportPenalty,
  );

  const domainCyclesPenalty = Math.min(30, domainCycles.length * 10);
  const fileCyclesPenalty = Math.min(15, fileCycles.length * 3);
  const crossDomainPenalty = Math.min(20, crossDomainViolations.length * 5);
  const layerViolationCount =
    layerViolations.length + forbiddenLayerImports.length;
  const layerPenalty = Math.min(20, layerViolationCount * 5);
  const concernPenalty = Math.min(15, concernAudit.total_violations * 3);
  const actionableSdpViolations = stabilityAudit.sdp_violations.filter(
    (sv) => !sv.advisory,
  );
  const sdpPenalty = Math.min(10, actionableSdpViolations.length * 3);
  const contractIssueCount =
    contractAudit.leaky_signatures.length + contractAudit.deep_imports.length;
  const contractPenalty = Math.min(10, contractIssueCount * 3);
  const gravityPenalty = Math.min(
    10,
    blastRadiusAudit.gravity_wells.length * 3,
  );
  const dipPenalty =
    dipAnalysis.concrete_bindings > 0
      ? Math.round(15 * (1 - dipAnalysis.dip_compliance_ratio))
      : 0;

  const scoreBreakdown: ScoreBreakdownItem[] = [
    {
      metric: "domain_cycles",
      count: domainCycles.length,
      penalty: domainCyclesPenalty,
      cap: 30,
    },
    {
      metric: "file_cycles",
      count: fileCycles.length,
      penalty: fileCyclesPenalty,
      cap: 15,
    },
    {
      metric: "cross_domain_violations",
      count: crossDomainViolations.length,
      penalty: crossDomainPenalty,
      cap: 20,
    },
    {
      metric: "layer_violations",
      count: layerViolationCount,
      penalty: layerPenalty,
      cap: 20,
    },
    {
      metric: "concern_violations",
      count: concernAudit.total_violations,
      penalty: concernPenalty,
      cap: 15,
    },
    {
      metric: "cohesion",
      count: cohesionIssueCount,
      penalty: cohesionDeduction,
      cap: 10,
    },
    {
      metric: "sdp_violations",
      count: actionableSdpViolations.length,
      penalty: sdpPenalty,
      cap: 10,
    },
    {
      metric: "contract_encapsulation",
      count: contractIssueCount,
      penalty: contractPenalty,
      cap: 10,
    },
    {
      metric: "gravity_wells",
      count: blastRadiusAudit.gravity_wells.length,
      penalty: gravityPenalty,
      cap: 10,
    },
    {
      metric: "hygiene",
      count:
        hygieneAudit.boundary_drift_count + hygieneAudit.dead_exports_count,
      penalty: hygieneDeduction,
      cap: 10,
    },
    {
      metric: "dip_coupling",
      count: dipAnalysis.concrete_bindings,
      penalty: dipPenalty,
      cap: 15,
    },
  ];

  const totalPenalty = scoreBreakdown.reduce(
    (sum, item) => sum + item.penalty,
    0,
  );
  const score = Math.max(0, 100 - totalPenalty);

  const registeredDomainCount = Object.keys(config.domains).length;
  let detectedPattern = "Layered Monolith (Concrete Coupling)";
  if (domainCycles.length > 0 || fileCycles.length > 2) {
    detectedPattern = "Tangled / Cyclic Architecture";
  } else if (registeredDomainCount <= 1 && dipAnalysis.total_bindings === 0) {
    detectedPattern =
      "Single-Domain / Monolith (insufficient cross-domain signal)";
  } else if (
    crossDomainViolations.length === 0 &&
    layerViolations.length === 0 &&
    forbiddenLayerImports.length === 0 &&
    dipAnalysis.total_bindings > 0 &&
    dipAnalysis.dip_compliance_ratio >= 0.85
  ) {
    detectedPattern = "Clean Layered / Hexagonal (DIP)";
  } else if (
    crossDomainViolations.length === 0 &&
    layerViolations.length === 0 &&
    forbiddenLayerImports.length === 0 &&
    dipAnalysis.total_bindings === 0
  ) {
    detectedPattern = "Clean Bounded Monolith (no DI class bindings)";
  } else if (
    layerViolations.length > 0 ||
    forbiddenLayerImports.length > 0 ||
    crossDomainViolations.length > 0
  ) {
    detectedPattern = "Mixed / Boundary-Drifting Monolith";
  }

  // Build leaf-first refactoring roadmap
  const fanInByFile = new Map<string, number>();
  for (const hub of nav?.analysis?.coupling_summary?.top_hubs ?? []) {
    fanInByFile.set(hub.path, hub.fan_in);
  }
  for (const leaf of nav?.analysis?.coupling_summary?.leaf_candidates ?? []) {
    if (!fanInByFile.has(leaf.path)) fanInByFile.set(leaf.path, leaf.fan_in);
  }

  const roadmap: RefactoringStep[] = [];
  let priority = 1;

  const formatCycleTarget = (nodes: string[], max = 8): string => {
    if (nodes.length <= max) return nodes.join(" <-> ");
    return `${nodes.slice(0, max).join(" <-> ")} <-> ... (+${nodes.length - max} more, SCC of ${nodes.length} nodes)`;
  };

  for (const cycle of domainCycles) {
    const cut = cycle.cheapest_cut;
    const target = formatCycleTarget(cycle.nodes);
    roadmap.push({
      phase: 1,
      category: "cycle",
      priority: priority++,
      target,
      action: cut
        ? `Break domain cycle via cheapest cut '${cut.from} -> ${cut.to}' (${cut.ref_count} ref(s)) by extracting a consumer interface or shared contract.`
        : `Break domain cycle (${target}) by inverting one dependency edge.`,
    });
  }

  for (const cycle of fileCycles.slice(0, 5)) {
    const cut = cycle.cheapest_cut;
    const target = formatCycleTarget(cycle.nodes);
    roadmap.push({
      phase: 1,
      category: "cycle",
      priority: priority++,
      target,
      action: cut
        ? `Break file cycle via cheapest cut '${cut.from} -> ${cut.to}' (${cut.ref_count} ref(s)).`
        : `Break file cycle (${target}).`,
    });
  }

  for (const v of forbiddenLayerImports) {
    roadmap.push({
      phase: 2,
      category: "infra_leak",
      priority: priority++,
      target: `${v.file}:${v.line}`,
      action: `Remove forbidden import '${v.imported_target}' from '${v.file}:${v.line}' and depend on an inner abstraction instead.`,
    });
  }

  for (const v of [...layerViolations, ...crossDomainViolations]) {
    roadmap.push({
      phase: 2,
      category: "layer_violation",
      priority: priority++,
      target: `${v.file}:${v.line}`,
      action: v.message,
    });
  }

  for (const ls of contractAudit.leaky_signatures.slice(0, 10)) {
    roadmap.push({
      phase: 2,
      category: "leaky_signature",
      priority: priority++,
      target: `${ls.file}:${ls.line}`,
      action: `Replace leaked '${ls.leaked_type}' (${ls.category}) in exported signature '${ls.symbol}' with a domain-owned abstraction.`,
    });
  }

  for (const di of contractAudit.deep_imports.slice(0, 10)) {
    roadmap.push({
      phase: 2,
      category: "deep_import",
      priority: priority++,
      target: `${di.file}:${di.line}`,
      action: `Replace deep cross-domain import to '${di.target_file}' with '${di.target_domain}' public contract/facade.`,
    });
  }

  const sortedConcrete: DipBindingFinding[] = [
    ...dipAnalysis.concrete_findings,
  ].sort((a, b) => {
    const bypassDelta =
      Number(Boolean(b.intra_package_layer_bypass)) -
      Number(Boolean(a.intra_package_layer_bypass));
    if (bypassDelta !== 0) return bypassDelta;
    const fanA = fanInByFile.get(a.file) ?? 0;
    const fanB = fanInByFile.get(b.file) ?? 0;
    return fanA - fanB || a.file.localeCompare(b.file) || a.line - b.line;
  });

  for (const finding of sortedConcrete.slice(0, 15)) {
    const bypassNote = finding.intra_package_layer_bypass
      ? " [intra-package layer bypass]"
      : "";
    roadmap.push({
      phase: 3,
      category: "dip_decoupling",
      priority: priority++,
      target: `${finding.file}:${finding.line}`,
      action: `Decouple '${finding.owner}.${finding.member}' from concrete '${finding.target_type}' to a consumer-defined interface${bypassNote}.`,
    });
  }

  for (const cv of concernAudit.violations.slice(0, 10)) {
    roadmap.push({
      phase: 4,
      category: "concern_placement",
      priority: priority++,
      target: `${cv.file}:${cv.line}`,
      action: `Move '${cv.concern}' call (${cv.matched_call}) from '${cv.layer}' to [${cv.allowed_layers.join(", ")}].`,
    });
  }

  for (const cf of cohesionAudit.findings.slice(0, 8)) {
    roadmap.push({
      phase: 4,
      category: "mixed_responsibility",
      priority: priority++,
      target: cf.file,
      action: `Split mixed-responsibility file (${cf.reason}) into cohesive single-concern modules.`,
    });
  }

  for (const sv of actionableSdpViolations.slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "sdp_violation",
      priority: priority++,
      target: `${sv.source_domain} -> ${sv.target_domain}`,
      action: `Invert SDP violation: stable domain '${sv.source_domain}' (I=${sv.source_instability}) depends on less stable '${sv.target_domain}' (I=${sv.target_instability}).`,
    });
  }

  for (const ps of contractAudit.public_surface
    .filter((p) => p.over_exposed)
    .slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "over_exposed_surface",
      priority: priority++,
      target: ps.domain,
      action: `Tighten public surface of '${ps.domain}': ${ps.cross_domain_used_symbols}/${ps.total_public_symbols} exported symbols (${Math.round(ps.public_surface_ratio * 100)}%) are used cross-domain.`,
    });
  }

  for (const gw of blastRadiusAudit.gravity_wells.slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "gravity_well",
      priority: priority++,
      target: gw.domain,
      action: `Split gravity-well domain '${gw.domain}': decouple outgoing dependencies on [${gw.outgoing_domains.join(", ")}] or move domain-specific helpers back to their owning modules.`,
    });
  }

  for (const lc of cohesionAudit.lcom_findings.slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "low_cohesion_class",
      priority: priority++,
      target: `${lc.file}:${lc.line}`,
      action: `Split low-cohesion class '${lc.class_name}' (LCOM4=${lc.lcom_components}, ${lc.method_count} methods across ${lc.lcom_components} disjoint state clusters).`,
    });
  }

  for (const bd of hygieneAudit.boundary_drift.slice(0, 5)) {
    roadmap.push({
      phase: 2,
      category: "boundary_drift",
      priority: priority++,
      target: `${bd.file}:${bd.line}`,
      action: bd.reason,
    });
  }

  for (const cd of stabilityAudit.coarse_domains.slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "coarse_domain",
      priority: priority++,
      target: cd.domain,
      action: `${cd.reason}. Split into finer subdomains in .septum/config.json.`,
    });
  }

  for (const dep of hygieneAudit.unused_manifest_dependencies.slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "unused_dependency",
      priority: priority++,
      target: `${dep.manifest}:${dep.package_name}`,
      action: `Remove unused '${dep.package_name}' (${dep.ecosystem}) from ${dep.manifest} or verify dynamic usage.`,
    });
  }

  for (const rh of hygieneAudit.repeated_heavy_calls.slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "redundant_heavy_call",
      priority: priority++,
      target: rh.orchestrator,
      action: `Hoist or cache repeated '${rh.heavy_call}' invoked across ${rh.callee_files.length} callees (${rh.callee_files.join(", ")}).`,
    });
  }

  for (const de of hygieneAudit.dead_exports.slice(0, 5)) {
    roadmap.push({
      phase: 4,
      category: "dead_export",
      priority: priority++,
      target: `${de.file}:${de.line}`,
      action: `Prune or internalize unreferenced exported ${de.kind} '${de.symbol}'.`,
    });
  }

  const compositionRoots = Object.entries(config.domains)
    .filter(([, cfg]) => cfg.role === "composition_root")
    .map(([name]) => name)
    .sort();

  const unclassifiedFolderCount =
    nav?.health?.unclassified_folders?.length ?? 0;
  const coverage = nav?.health?.coverage ?? "complete";
  return {
    schema: "septum.architecture_audit.v1",
    status: nav && nav.domains.length > 0 ? "success" : "NOT_INDEXED",
    workspace_revision: nav?.workspace_revision ?? repo.getWorkspaceRevision(),
    detected_pattern: detectedPattern,
    score,
    score_breakdown: scoreBreakdown,
    coverage,
    unclassified_folders: unclassifiedFolderCount,
    summary: {
      total_domains: nav?.domains.length ?? 0,
      composition_roots: compositionRoots,
      cross_domain_violations: crossDomainViolations.length,
      layer_violations: layerViolations.length,
      forbidden_layer_imports: forbiddenLayerImports.length,
      concern_violations: concernAudit.total_violations,
      mixed_responsibility_files: cohesionAudit.mixed_responsibility_count,
      low_cohesion_classes: cohesionAudit.low_cohesion_classes,
      sdp_violations: stabilityAudit.sdp_violations.length,
      zone_of_pain_domains: zoneOfPainDomains.length,
      coarse_domains: stabilityAudit.coarse_domains.length,
      leaky_signatures: contractAudit.leaky_signatures.length,
      deep_imports: contractAudit.deep_imports.length,
      over_exposed_domains: contractAudit.over_exposed_domains,
      high_blast_radius_files: blastRadiusAudit.high_blast_radius_count,
      gravity_well_domains: blastRadiusAudit.gravity_wells.length,
      dead_exports: hygieneAudit.dead_exports_count,
      boundary_drift: hygieneAudit.boundary_drift_count,
      unused_manifest_dependencies:
        hygieneAudit.unused_manifest_dependencies_count,
      repeated_heavy_calls: hygieneAudit.repeated_heavy_calls_count,
      domain_cycles: domainCycles.length,
      file_cycles: fileCycles.length,
      dip_compliance_ratio: dipAnalysis.dip_compliance_ratio,
      interface_bindings: dipAnalysis.interface_bindings,
      concrete_bindings: dipAnalysis.concrete_bindings,
    },
    dip_analysis: dipAnalysis,
    ...(concernAudit.rules_evaluated > 0
      ? { concern_audit: concernAudit }
      : {}),
    cohesion_audit: cohesionAudit,
    stability_audit: stabilityAudit,
    contract_audit: contractAudit,
    blast_radius_audit: blastRadiusAudit,
    hygiene_audit: hygieneAudit,
    ...(riskSignals ? { risk_signals: riskSignals } : {}),
    ...(nav?.analysis?.coupling_summary
      ? { coupling_summary: nav.analysis.coupling_summary }
      : {}),
    domain_cycles: domainCycles,
    file_cycles: fileCycles,
    refactoring_roadmap: roadmap,
  };
}
