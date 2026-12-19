import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import type { NavigationFile } from "../../types/index.ts";

type StabilityZone = "balanced" | "zone_of_pain" | "zone_of_uselessness";

interface DomainStabilityMetric {
  domain: string;
  role: string;
  afferent_ca: number;
  efferent_ce: number;
  instability: number;
  abstractness: number;
  distance: number;
  zone: StabilityZone;
}

interface SdpViolation {
  source_domain: string;
  source_instability: number;
  target_domain: string;
  target_instability: number;
  edge_count: number;
  advisory?: boolean;
  advisory_reason?: string;
}

interface CoarseDomainFinding {
  domain: string;
  file_count: number;
  file_share: number;
  reason: string;
}

export interface StabilityAuditSummary {
  domains: DomainStabilityMetric[];
  sdp_violations: SdpViolation[];
  coarse_domains: CoarseDomainFinding[];
}

const ABSTRACT_SYMBOL_KINDS = new Set([
  "interface",
  "type",
  "type_alias",
  "trait",
  "protocol",
  "enum",
]);
const CONCRETE_TOP_LEVEL_KINDS = new Set(["class", "struct", "function"]);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

const FRAMEWORK_HOOK_DOMAINS = new Set([
  "logging",
  "observers",
  "listeners",
  "notifications",
  "mail",
  "events",
]);

/**
 * Compute Robert C. Martin's package stability metrics (Ca, Ce, I, A, Main Sequence D)
 * per domain and detect Stable Dependencies Principle (SDP) violations.
 */
export function analyzeDomainStability(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  files: readonly NavigationFile[],
  domainEdges: ReadonlyArray<{ from: string; to: string; count: number }>,
  options?: { isLaravel?: boolean },
): StabilityAuditSummary {
  const domainByFile = new Map<string, string>();
  const fileCountByDomain = new Map<string, number>();
  const domainSet = new Set<string>(Object.keys(config.domains));
  for (const f of files) {
    domainByFile.set(f.path, f.domain);
    fileCountByDomain.set(f.domain, (fileCountByDomain.get(f.domain) ?? 0) + 1);
    domainSet.add(f.domain);
  }

  const abstractCounts = new Map<string, number>();
  const totalTopLevelCounts = new Map<string, number>();

  for (const sym of repo.getAllSymbolsWithFiles()) {
    const domain = domainByFile.get(sym.file_path);
    if (!domain) continue;
    if (ABSTRACT_SYMBOL_KINDS.has(sym.kind)) {
      abstractCounts.set(domain, (abstractCounts.get(domain) ?? 0) + 1);
      totalTopLevelCounts.set(
        domain,
        (totalTopLevelCounts.get(domain) ?? 0) + 1,
      );
    } else if (CONCRETE_TOP_LEVEL_KINDS.has(sym.kind)) {
      totalTopLevelCounts.set(
        domain,
        (totalTopLevelCounts.get(domain) ?? 0) + 1,
      );
    }
  }

  const caByDomain = new Map<string, number>();
  const ceByDomain = new Map<string, number>();
  for (const edge of domainEdges) {
    if (edge.from === edge.to) continue;
    ceByDomain.set(edge.from, (ceByDomain.get(edge.from) ?? 0) + edge.count);
    caByDomain.set(edge.to, (caByDomain.get(edge.to) ?? 0) + edge.count);
  }

  const instabilityByDomain = new Map<string, number>();
  const domains: DomainStabilityMetric[] = [];

  for (const domain of [...domainSet].sort()) {
    const role = config.domains[domain]?.role ?? "module";
    const ca = caByDomain.get(domain) ?? 0;
    const ce = ceByDomain.get(domain) ?? 0;
    const instability = ca + ce === 0 ? 0 : round2(ce / (ca + ce));
    const totalTop = totalTopLevelCounts.get(domain) ?? 0;
    const abstractCount = abstractCounts.get(domain) ?? 0;
    const abstractness = totalTop === 0 ? 0 : round2(abstractCount / totalTop);
    const distance = round2(Math.abs(abstractness + instability - 1));

    let zone: StabilityZone = "balanced";
    if (role !== "composition_root") {
      if (instability < 0.3 && abstractness < 0.2 && ca > 0) {
        zone = "zone_of_pain";
      } else if (instability > 0.7 && abstractness > 0.8) {
        zone = "zone_of_uselessness";
      }
    }

    instabilityByDomain.set(domain, instability);
    domains.push({
      domain,
      role,
      afferent_ca: ca,
      efferent_ce: ce,
      instability,
      abstractness,
      distance,
      zone,
    });
  }

  const sdpViolations: SdpViolation[] = [];
  for (const edge of domainEdges) {
    if (edge.from === edge.to) continue;
    if (config.domains[edge.from]?.role === "composition_root") continue;
    const sourceI = instabilityByDomain.get(edge.from) ?? 0;
    const targetI = instabilityByDomain.get(edge.to) ?? 0;
    // Flag when a significantly more stable domain depends on a significantly less stable domain
    if (sourceI + 0.25 < targetI) {
      const targetLeaf = edge.to.split("/").pop()?.toLowerCase() ?? edge.to;
      const isFrameworkHookAdvisory =
        Boolean(options?.isLaravel) &&
        edge.count === 1 &&
        FRAMEWORK_HOOK_DOMAINS.has(targetLeaf);
      sdpViolations.push({
        source_domain: edge.from,
        source_instability: sourceI,
        target_domain: edge.to,
        target_instability: targetI,
        edge_count: edge.count,
        ...(isFrameworkHookAdvisory
          ? { advisory: true, advisory_reason: "single_framework_hook" }
          : {}),
      });
    }
  }

  sdpViolations.sort(
    (a, b) =>
      b.target_instability -
        b.source_instability -
        (a.target_instability - a.source_instability) ||
      b.edge_count - a.edge_count,
  );

  const thresholds = config.settings.architecture_thresholds;
  const maxCoarseFiles = thresholds?.coarse_domain_max_files ?? 150;
  const maxCoarseShare = thresholds?.coarse_domain_file_share ?? 0.5;
  const totalFiles = files.length;
  const coarseDomains: CoarseDomainFinding[] = [];

  for (const [domain, count] of [...fileCountByDomain.entries()].sort(
    (a, b) => b[1] - a[1],
  )) {
    const share = totalFiles > 0 ? round2(count / totalFiles) : 0;
    const reasons: string[] = [];
    if (count >= maxCoarseFiles) {
      reasons.push(`${count} files (>= ${maxCoarseFiles})`);
    }
    if (totalFiles >= 20 && share >= maxCoarseShare) {
      reasons.push(
        `${Math.round(share * 100)}% of workspace (>= ${Math.round(maxCoarseShare * 100)}%)`,
      );
    }
    if (reasons.length > 0) {
      coarseDomains.push({
        domain,
        file_count: count,
        file_share: share,
        reason: `Domain '${domain}' is overly coarse (${reasons.join(", ")}), which hides intra-domain boundaries and cycles`,
      });
    }
  }

  return {
    domains,
    sdp_violations: sdpViolations,
    coarse_domains: coarseDomains,
  };
}
