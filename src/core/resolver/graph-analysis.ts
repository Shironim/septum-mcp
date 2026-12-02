import type { ImportRelationship, NavigationFile } from "../../types/index.ts";

export interface CycleReportItem {
  nodes: string[];
  size: number;
  cross_domain?: boolean;
}

export interface OrphanFileItem {
  path: string;
  domain: string;
  archetype: string;
}

export interface GraphHealthAnalysis {
  basis: "static_imports_only";
  domain_cycles: CycleReportItem[];
  file_cycles: CycleReportItem[];
  orphan_files: OrphanFileItem[];
  accounting: {
    total_domain_cycles: number;
    returned_domain_cycles: number;
    total_file_cycles: number;
    returned_file_cycles: number;
    total_orphan_files: number;
    returned_orphan_files: number;
  };
}

/**
 * Deterministic Tarjan strongly connected components algorithm in O(V + E).
 * Returns SCCs of size >= 2 sorted deterministically.
 */
export function findStronglyConnectedComponents(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const nodes = [...adjacency.keys()].sort((a, b) => a.localeCompare(b));

  // Iterative Tarjan avoids stack overflow on deep graphs.
  type Frame = {
    node: string;
    neighbors: string[];
    nextIdx: number;
  };

  const strongConnect = (startNode: string) => {
    const callStack: Frame[] = [];
    const enter = (node: string) => {
      indices.set(node, index);
      lowlink.set(node, index);
      index++;
      stack.push(node);
      onStack.add(node);
      const neighbors = [...(adjacency.get(node) ?? [])].sort((a, b) => a.localeCompare(b));
      callStack.push({ node, neighbors, nextIdx: 0 });
    };

    enter(startNode);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      if (frame.nextIdx < frame.neighbors.length) {
        const neighbor = frame.neighbors[frame.nextIdx++]!;
        if (!indices.has(neighbor)) {
          enter(neighbor);
        } else if (onStack.has(neighbor)) {
          const curLow = lowlink.get(frame.node)!;
          const neighborIdx = indices.get(neighbor)!;
          if (neighborIdx < curLow) {
            lowlink.set(frame.node, neighborIdx);
          }
        }
      } else {
        callStack.pop();
        const node = frame.node;
        const nodeLow = lowlink.get(node)!;
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]!.node;
          const parentLow = lowlink.get(parent)!;
          if (nodeLow < parentLow) {
            lowlink.set(parent, nodeLow);
          }
        }
        if (nodeLow === indices.get(node)) {
          const scc: string[] = [];
          while (true) {
            const member = stack.pop()!;
            onStack.delete(member);
            scc.push(member);
            if (member === node) break;
          }
          if (scc.length >= 2) {
            scc.sort((a, b) => a.localeCompare(b));
            components.push(scc);
          }
        }
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return components.sort((a, b) => a[0]!.localeCompare(b[0]!) || a.length - b.length);
}

/**
 * Finds a shortest deterministic directed simple cycle within a strongly connected component.
 */
export function findRepresentativeCycleInScc(
  scc: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  preferredStart?: string,
): string[] {
  if (scc.length < 2) return [...scc];
  const sccSet = new Set(scc);
  const start = preferredStart && sccSet.has(preferredStart) ? preferredStart : scc[0]!;
  const startNeighbors = [...(adjacency.get(start) ?? [])]
    .filter((n) => sccSet.has(n) && n !== start)
    .sort((a, b) => a.localeCompare(b));

  for (const firstNext of startNeighbors) {
    const parent = new Map<string, string | null>([[firstNext, null]]);
    const queue: string[] = [firstNext];
    let head = 0;

    while (head < queue.length) {
      const current = queue[head++]!;
      const neighbors = [...(adjacency.get(current) ?? [])]
        .filter((n) => sccSet.has(n))
        .sort((a, b) => a.localeCompare(b));

      for (const next of neighbors) {
        if (next === start) {
          const tail: string[] = [];
          let cur: string | null = current;
          while (cur !== null) {
            tail.push(cur);
            cur = parent.get(cur) ?? null;
          }
          tail.reverse();
          return [start, ...tail];
        }
        if (!parent.has(next)) {
          parent.set(next, current);
          queue.push(next);
        }
      }
    }
  }

  return [...scc];
}

const ENTRYPOINT_BASENAMES = /^(?:main|index|app|server|cli|entry|bootstrap|artisan|manage)\.[^.]+$/i;
const NEXT_ROUTE_BASENAMES = /^(?:page|layout|loading|error|not-found|template|default|route|middleware|instrumentation|global-error)\.[^.]+$/i;
const TEST_OR_DECL_PATTERNS = /(?:^|\/)(?:__tests__|tests?|e2e|playwright|spec)\/|\.(?:test|spec|e2e|config|d)\.[^.]+$/i;
const ROUTE_DIR_PATTERNS = /(?:^|\/)(?:pages|routes|app\/api|bin|cmd)\//i;

export function isLikelyEntrypointFile(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  if (TEST_OR_DECL_PATTERNS.test(norm) || ROUTE_DIR_PATTERNS.test(norm)) {
    return true;
  }
  const base = norm.split("/").pop() ?? norm;
  if (ENTRYPOINT_BASENAMES.test(base) || NEXT_ROUTE_BASENAMES.test(base)) {
    return true;
  }
  return false;
}

export function isTypeOnlyImport(statement?: string): boolean {
  if (!statement) return false;
  return /^\s*(?:import|export)\s+type\b/.test(statement.trim());
}

export function analyzeDependencyGraph(params: {
  scopedFiles: readonly NavigationFile[];
  allFilesByPath: ReadonlyMap<string, NavigationFile>;
  relationships: readonly ImportRelationship[];
  entrypointFiles: ReadonlySet<string>;
  maxCycles?: number;
  maxOrphans?: number;
}): GraphHealthAnalysis {
  const {
    scopedFiles,
    allFilesByPath,
    relationships,
    entrypointFiles,
    maxCycles = 50,
    maxOrphans = 50,
  } = params;

  const scopedPaths = new Set(scopedFiles.map((f) => f.path));
  const inboundCount = new Map<string, number>();
  const fileAdjacency = new Map<string, Set<string>>();
  const domainAdjacency = new Map<string, Set<string>>();

  const addEdge = (graph: Map<string, Set<string>>, from: string, to: string) => {
    if (from === to) return;
    let neighbors = graph.get(from);
    if (!neighbors) {
      neighbors = new Set();
      graph.set(from, neighbors);
    }
    neighbors.add(to);
  };

  for (const edge of relationships) {
    if (edge.freshness !== "current" || edge.resolution.status !== "resolved") continue;
    const source = edge.source.file;
    const targets = [...new Set(edge.resolution.targets.flatMap((t) => t.files))];
    const typeOnly = isTypeOnlyImport(edge.source.statement);
    const sourceDomain = allFilesByPath.get(source)?.domain;

    for (const target of targets) {
      if (target !== source) {
        inboundCount.set(target, (inboundCount.get(target) ?? 0) + 1);
      }

      if (typeOnly) continue;

      if (scopedPaths.has(source) && scopedPaths.has(target)) {
        addEdge(fileAdjacency, source, target);
      }

      const targetDomain = allFilesByPath.get(target)?.domain;
      if (
        sourceDomain &&
        targetDomain &&
        sourceDomain !== "root" &&
        targetDomain !== "root" &&
        sourceDomain !== targetDomain
      ) {
        addEdge(domainAdjacency, sourceDomain, targetDomain);
      }
    }
  }

  const domainSccs = findStronglyConnectedComponents(domainAdjacency);
  const fileSccs = findStronglyConnectedComponents(fileAdjacency);

  const allDomainCycles: CycleReportItem[] = domainSccs.map((nodes) => ({
    nodes,
    size: nodes.length,
  }));

  const allFileCycles: CycleReportItem[] = fileSccs.map((nodes) => {
    const domains = new Set(nodes.map((n) => allFilesByPath.get(n)?.domain).filter(Boolean));
    return {
      nodes,
      size: nodes.length,
      cross_domain: domains.size > 1,
    };
  });

  const allOrphans: OrphanFileItem[] = scopedFiles
    .filter((file) => {
      if ((inboundCount.get(file.path) ?? 0) > 0) return false;
      if (entrypointFiles.has(file.path)) return false;
      if (isLikelyEntrypointFile(file.path)) return false;
      return true;
    })
    .map((file) => ({
      path: file.path,
      domain: file.domain,
      archetype: file.archetype,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const domainCycles = allDomainCycles.slice(0, maxCycles);
  const fileCycles = allFileCycles.slice(0, maxCycles);
  const orphanFiles = allOrphans.slice(0, maxOrphans);

  return {
    basis: "static_imports_only",
    domain_cycles: domainCycles,
    file_cycles: fileCycles,
    orphan_files: orphanFiles,
    accounting: {
      total_domain_cycles: allDomainCycles.length,
      returned_domain_cycles: domainCycles.length,
      total_file_cycles: allFileCycles.length,
      returned_file_cycles: fileCycles.length,
      total_orphan_files: allOrphans.length,
      returned_orphan_files: orphanFiles.length,
    },
  };
}
