import type { BoundaryViolation } from "../../types/index.ts";
import type {
  BoundarySnapshotRecord,
  StoredBoundarySnapshotItem,
} from "../database/repositories/boundary-snapshot.repository.ts";
import { getCanonicalCycleKey } from "./evaluator.ts";

export function resolveBoundarySnapshotKey(
  scope: "all" | "domain" | "staged",
  domain?: string,
): string {
  if (scope === "domain" && domain) {
    return `domain:${domain.trim().toLowerCase()}`;
  }
  return "all";
}

function normalizePath(pathValue: string): string {
  return pathValue.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Compute a line-shift-resilient fingerprint for a boundary violation or cycle.
 * Import line shifts within the same file preserve identity; duplicate identical
 * imports in a file are handled via multiset counting during diffing.
 */
function fingerprintBoundaryViolation(violation: BoundaryViolation): string {
  if (violation.rule === "circular_dependency") {
    const canonicalCycle = getCanonicalCycleKey(violation);
    if (canonicalCycle) {
      return `cycle:${canonicalCycle}`;
    }
    const arrowMatch = violation.message.match(
      /Circular (file|domain) dependency detected:\s*(.+?)(?:\s*\(SCC of |\.\s*$|$)/,
    );
    if (arrowMatch?.[2]) {
      const nodes = arrowMatch[2]
        .split("->")
        .map((n) => n.trim())
        .filter(Boolean);
      if (nodes.length > 1 && nodes[0] === nodes[nodes.length - 1]) {
        nodes.pop();
      }
      return `cycle:${[...new Set(nodes)].sort().join(",")}`;
    }
    return `cycle:${violation.message}`;
  }

  return [
    violation.rule,
    normalizePath(violation.file),
    violation.source_domain,
    violation.target_domain,
    violation.imported_target.trim(),
  ].join("\0");
}

export function toStoredSnapshotItems(
  items: readonly BoundaryViolation[],
): StoredBoundarySnapshotItem[] {
  return items.map((item) => ({
    ...item,
    fingerprint: fingerprintBoundaryViolation(item),
  }));
}

interface MultisetDiffResult<T extends BoundaryViolation> {
  newItems: T[];
  baselineItems: T[];
  resolvedItems: StoredBoundarySnapshotItem[];
}

function diffBoundaryItems<T extends BoundaryViolation>(
  currentItems: readonly T[],
  baselineItems: readonly StoredBoundarySnapshotItem[],
  includeResolved: boolean,
): MultisetDiffResult<T> {
  const baselineCounts = new Map<string, number>();
  for (const item of baselineItems) {
    const fp = item.fingerprint || fingerprintBoundaryViolation(item);
    baselineCounts.set(fp, (baselineCounts.get(fp) ?? 0) + 1);
  }

  const remainingBaseline = new Map(baselineCounts);
  const newResult: T[] = [];
  const existingResult: T[] = [];

  for (const item of currentItems) {
    const fp = fingerprintBoundaryViolation(item);
    const left = remainingBaseline.get(fp) ?? 0;
    if (left > 0) {
      remainingBaseline.set(fp, left - 1);
      existingResult.push({ ...item, pre_existing: true });
    } else {
      newResult.push(item);
    }
  }

  const resolvedResult: StoredBoundarySnapshotItem[] = [];
  if (includeResolved) {
    const toEmit = new Map(remainingBaseline);
    for (const item of baselineItems) {
      const fp = item.fingerprint || fingerprintBoundaryViolation(item);
      const count = toEmit.get(fp) ?? 0;
      if (count > 0) {
        toEmit.set(fp, count - 1);
        resolvedResult.push(item);
      }
    }
  }

  return {
    newItems: newResult,
    baselineItems: existingResult,
    resolvedItems: resolvedResult,
  };
}

export interface BoundarySnapshotDiff {
  new_violations: BoundaryViolation[];
  baseline_violations: BoundaryViolation[];
  resolved_violations?: StoredBoundarySnapshotItem[];
  new_warnings: BoundaryViolation[];
  baseline_warnings: BoundaryViolation[];
  resolved_warnings?: StoredBoundarySnapshotItem[];
}

export function diffAgainstBoundarySnapshot(
  currentViolations: readonly BoundaryViolation[],
  currentWarnings: readonly BoundaryViolation[],
  snapshot: BoundarySnapshotRecord,
  includeResolved: boolean,
): BoundarySnapshotDiff {
  const vDiff = diffBoundaryItems(
    currentViolations,
    snapshot.violations,
    includeResolved,
  );
  const wDiff = diffBoundaryItems(
    currentWarnings,
    snapshot.warnings,
    includeResolved,
  );

  return {
    new_violations: vDiff.newItems,
    baseline_violations: vDiff.baselineItems,
    ...(includeResolved ? { resolved_violations: vDiff.resolvedItems } : {}),
    new_warnings: wDiff.newItems,
    baseline_warnings: wDiff.baselineItems,
    ...(includeResolved ? { resolved_warnings: wDiff.resolvedItems } : {}),
  };
}
