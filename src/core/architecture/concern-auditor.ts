import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import { blankCommentsAndStrings } from "../parser/boundary-tracker.ts";
import {
  getEffectiveLayerRules,
  resolveFileLayer,
} from "../boundary/layer-policy.ts";
import type { ConcernRule, NavigationFile } from "../../types/index.ts";
import type { AuditFileCache } from "./audit-cache.ts";

interface ConcernViolation {
  concern: string;
  file: string;
  domain: string;
  layer: string;
  line: number;
  matched_call: string;
  allowed_layers: string[];
  message: string;
}

interface ConcernPlacementSummary {
  concern: string;
  allowed_layers: string[];
  observed_layers: Record<string, number>;
  violations_count: number;
}

export interface ConcernAuditSummary {
  rules_evaluated: number;
  total_violations: number;
  placement_summary: ConcernPlacementSummary[];
  violations: ConcernViolation[];
}

function compileCallPattern(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[A-Za-z0-9_.$]*");
  return new RegExp(`(?<![A-Za-z0-9_$.])${escaped}(?![A-Za-z0-9_$])`);
}

/**
 * Evaluate declarative cross-cutting concern placement rules (e.g. audit.*, tx.*, http.*)
 * against indexed files and their resolved architectural layers.
 */
export function auditConcernPlacement(
  config: ValidatedSeptumConfig,
  projectRoot: string,
  files: readonly NavigationFile[],
  cache?: AuditFileCache,
): ConcernAuditSummary {
  const rules: readonly ConcernRule[] = config.settings.concern_rules ?? [];
  if (rules.length === 0) {
    return {
      rules_evaluated: 0,
      total_violations: 0,
      placement_summary: [],
      violations: [],
    };
  }

  const compiled = rules.map((rule) => ({
    rule,
    regexes: rule.call_patterns.map(compileCallPattern),
    observedLayers: new Map<string, number>(),
    violationsCount: 0,
  }));

  const violations: ConcernViolation[] = [];

  for (const file of files) {
    const layerRules = getEffectiveLayerRules(file.domain, config);
    const layer = resolveFileLayer(
      file.path,
      layerRules,
      config.domains[file.domain]?.archetypes,
      file.archetype,
    );
    if (!layer) continue;

    let content: string | null = null;
    if (cache) {
      content = cache.getContent(projectRoot, file.path);
      if (content === null) continue;
    } else {
      const absPath = resolve(projectRoot, file.path);
      if (!existsSync(absPath)) continue;

      try {
        content = readFileSync(absPath, "utf-8");
      } catch {
        continue;
      }
    }

    const cleanLines = blankCommentsAndStrings(content).split("\n");
    for (let i = 0; i < cleanLines.length; i++) {
      const lineText = cleanLines[i];
      if (!lineText || !lineText.trim()) continue;
      const lineNum = i + 1;

      for (const entry of compiled) {
        let matchedText: string | null = null;
        for (const rx of entry.regexes) {
          const m = rx.exec(lineText);
          if (m?.[0]) {
            matchedText = m[0];
            break;
          }
        }
        if (!matchedText) continue;

        entry.observedLayers.set(
          layer,
          (entry.observedLayers.get(layer) ?? 0) + 1,
        );
        const isForbidden =
          entry.rule.forbidden_layers?.includes(layer) ?? false;
        const isAllowed =
          entry.rule.allowed_layers.includes(layer) && !isForbidden;
        if (!isAllowed) {
          entry.violationsCount += 1;
          violations.push({
            concern: entry.rule.concern,
            file: file.path,
            domain: file.domain,
            layer,
            line: lineNum,
            matched_call: matchedText,
            allowed_layers: entry.rule.allowed_layers,
            message: `Concern '${entry.rule.concern}' (${matchedText}) called in layer '${layer}' (${file.path}:${lineNum}); allowed only in [${entry.rule.allowed_layers.join(", ")}].`,
          });
        }
      }
    }
  }

  return {
    rules_evaluated: rules.length,
    total_violations: violations.length,
    placement_summary: compiled.map((c) => ({
      concern: c.rule.concern,
      allowed_layers: c.rule.allowed_layers,
      observed_layers: Object.fromEntries(
        [...c.observedLayers.entries()].sort((a, b) =>
          a[0].localeCompare(b[0]),
        ),
      ),
      violations_count: c.violationsCount,
    })),
    violations,
  };
}
