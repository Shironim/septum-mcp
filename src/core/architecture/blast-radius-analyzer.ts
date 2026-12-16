import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import { buildImportEvidence } from "../resolver/dependency-analysis.ts";
import type { ImportEvidence } from "../resolver/import-evidence.ts";
import type { NavigationFile } from "../../types/index.ts";

interface BlastRadiusHotspot {
  file: string;
  domain: string;
  direct_fan_in: number;
  transitive_dependents: number;
  blast_radius_percent: number;
}

interface GravityWellFinding {
  domain: string;
  incoming_domains: string[];
  outgoing_domains: string[];
  incoming_edges: number;
  outgoing_edges: number;
  reason: string;
}

export interface BlastRadiusAuditSummary {
  total_files_evaluated: number;
  high_blast_radius_count: number;
  top_hotspots: BlastRadiusHotspot[];
  gravity_wells: GravityWellFinding[];
}

const UTILITY_DOMAIN_PATTERN =
  /(?:^|[_-])(utils?|shared|common|helpers?|misc)(?:$|[_-])/i;

/**
 * Compute file-level transitive blast radius via reverse-dependency BFS
 * and detect utility/shared gravity-well dumping grounds that depend back on core/business domains.
 */
export function analyzeBlastRadiusAndGravity(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  projectRoot: string,
  allFiles: readonly NavigationFile[],
  scopedFiles: readonly NavigationFile[],
  domainEdges: ReadonlyArray<{ from: string; to: string; count: number }>,
  sharedEvidence?: ImportEvidence,
): BlastRadiusAuditSummary {
  const fileInfoByPath = new Map<string, NavigationFile>();
  for (const f of allFiles) {
    fileInfoByPath.set(f.path, f);
  }

  const importersByTarget = new Map<string, Set<string>>();
  const evidence =
    sharedEvidence ?? buildImportEvidence(repo.dependencies, projectRoot);

  for (const edge of evidence.relationships) {
    const sourceFile = edge.source.file;
    if (!fileInfoByPath.has(sourceFile)) continue;
    for (const target of edge.resolution.targets) {
      for (const targetFile of target.files) {
        if (
          !targetFile ||
          targetFile === sourceFile ||
          !fileInfoByPath.has(targetFile)
        )
          continue;
        let importers = importersByTarget.get(targetFile);
        if (!importers) {
          importers = new Set<string>();
          importersByTarget.set(targetFile, importers);
        }
        importers.add(sourceFile);
      }
    }
  }

  const totalFiles = allFiles.length;
  const hotspots: BlastRadiusHotspot[] = [];

  for (const file of scopedFiles) {
    const directImporters = importersByTarget.get(file.path);
    if (!directImporters || directImporters.size === 0) continue;

    const visited = new Set<string>();
    const queue: string[] = [...directImporters];
    for (const imp of directImporters) {
      visited.add(imp);
    }

    let head = 0;
    while (head < queue.length) {
      const current = queue[head++]!;
      const nextImporters = importersByTarget.get(current);
      if (!nextImporters) continue;
      for (const next of nextImporters) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    const transitiveDependents = visited.size;
    const blastRadiusPercent =
      totalFiles > 0
        ? Math.round((transitiveDependents / totalFiles) * 100)
        : 0;

    hotspots.push({
      file: file.path,
      domain: file.domain,
      direct_fan_in: directImporters.size,
      transitive_dependents: transitiveDependents,
      blast_radius_percent: blastRadiusPercent,
    });
  }

  hotspots.sort(
    (a, b) =>
      b.transitive_dependents - a.transitive_dependents ||
      b.direct_fan_in - a.direct_fan_in ||
      a.file.localeCompare(b.file),
  );

  const highBlastRadiusCount = hotspots.filter(
    (h) => h.blast_radius_percent >= 25 && h.transitive_dependents >= 3,
  ).length;

  // Gravity-well / utility dumping ground detection
  const incomingByDomain = new Map<
    string,
    { domains: Set<string>; edges: number }
  >();
  const outgoingByDomain = new Map<
    string,
    { domains: Set<string>; edges: number }
  >();

  for (const edge of domainEdges) {
    if (edge.from === edge.to) continue;
    const fromRole = config.domains[edge.from]?.role ?? "module";
    const toRole = config.domains[edge.to]?.role ?? "module";

    if (fromRole !== "composition_root") {
      const inc = incomingByDomain.get(edge.to) ?? {
        domains: new Set<string>(),
        edges: 0,
      };
      inc.domains.add(edge.from);
      inc.edges += edge.count;
      incomingByDomain.set(edge.to, inc);
    }

    if (
      toRole !== "composition_root" &&
      edge.to !== "types" &&
      !UTILITY_DOMAIN_PATTERN.test(edge.to)
    ) {
      const out = outgoingByDomain.get(edge.from) ?? {
        domains: new Set<string>(),
        edges: 0,
      };
      out.domains.add(edge.to);
      out.edges += edge.count;
      outgoingByDomain.set(edge.from, out);
    }
  }

  const scopedDomainSet = new Set(scopedFiles.map((f) => f.domain));
  const gravityWells: GravityWellFinding[] = [];

  for (const domain of [...scopedDomainSet].sort()) {
    if (!UTILITY_DOMAIN_PATTERN.test(domain)) continue;
    if (config.domains[domain]?.role === "composition_root") continue;
    const inc = incomingByDomain.get(domain);
    const out = outgoingByDomain.get(domain);
    if (!inc || !out) continue;
    if (inc.domains.size >= 2 && out.edges > 0) {
      const incomingDomains = [...inc.domains].sort();
      const outgoingDomains = [...out.domains].sort();
      gravityWells.push({
        domain,
        incoming_domains: incomingDomains,
        outgoing_domains: outgoingDomains,
        incoming_edges: inc.edges,
        outgoing_edges: out.edges,
        reason: `utility/shared domain '${domain}' is imported by [${incomingDomains.join(", ")}] and depends back on [${outgoingDomains.join(", ")}]`,
      });
    }
  }

  return {
    total_files_evaluated: scopedFiles.length,
    high_blast_radius_count: highBlastRadiusCount,
    top_hotspots: hotspots.slice(0, 10),
    gravity_wells: gravityWells,
  };
}
