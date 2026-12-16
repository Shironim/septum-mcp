import type { ValidatedSeptumConfig } from "../config/schema.ts";
import { detectArchetype } from "../parser/extractors/base.ts";
import type {
  BoundaryViolation,
  ImportResolution,
  LayerRule,
} from "../../types/index.ts";

function normalizePosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function matchesGlobOrBasename(filePath: string, pattern: string): boolean {
  const normFile = normalizePosix(filePath);
  const normPat = normalizePosix(pattern);
  if (new Bun.Glob(normPat).match(normFile)) {
    return true;
  }
  if (!normPat.includes("/")) {
    const slash = normFile.lastIndexOf("/");
    const base = slash >= 0 ? normFile.slice(slash + 1) : normFile;
    return new Bun.Glob(normPat).match(base);
  }
  return false;
}

function matchesImportPattern(target: string, pattern: string): boolean {
  const normTarget = normalizePosix(target).trim();
  const normPat = normalizePosix(pattern).trim();
  if (!normPat) return false;
  if (normPat.includes("*")) {
    return new Bun.Glob(normPat).match(normTarget);
  }
  return (
    normTarget === normPat ||
    normTarget.startsWith(`${normPat}/`) ||
    normTarget.endsWith(`/${normPat}`) ||
    normTarget.includes(`/${normPat}/`) ||
    normTarget.includes(normPat)
  );
}

/** Resolve the effective layer policy list for a domain (domain override takes precedence over global settings). */
export function getEffectiveLayerRules(
  sourceDomain: string,
  config: ValidatedSeptumConfig,
): LayerRule[] {
  const domainRules = config.domains[sourceDomain]?.layer_policy;
  if (domainRules && domainRules.length > 0) return domainRules;
  return config.settings.layer_policy ?? [];
}

/** Resolve a file's architectural layer name using explicit glob patterns first, then archetype fallback. */
export function resolveFileLayer(
  filePath: string,
  rules: readonly LayerRule[],
  domainArchetypes?: Record<string, string>,
  indexedArchetype?: string,
): string | undefined {
  for (const rule of rules) {
    if (rule.patterns?.some((pat) => matchesGlobOrBasename(filePath, pat))) {
      return rule.layer;
    }
  }
  const archetype =
    indexedArchetype && indexedArchetype !== "unknown"
      ? indexedArchetype
      : detectArchetype(filePath, domainArchetypes ?? {});
  if (rules.some((r) => r.layer === archetype)) {
    return archetype;
  }
  return archetype !== "unknown" ? archetype : undefined;
}

/** Check whether an import target violates a layer's forbidden_imports list (works for external and internal imports). */
export function evaluateForbiddenLayerImport(params: {
  sourceFile: string;
  sourceDomain: string;
  targetDomain?: string;
  line: number;
  target: string;
  rules: readonly LayerRule[];
  domainArchetypes?: Record<string, string>;
  indexedSourceArchetype?: string;
}): BoundaryViolation | null {
  const {
    sourceFile,
    sourceDomain,
    targetDomain,
    line,
    target,
    rules,
    domainArchetypes,
    indexedSourceArchetype,
  } = params;
  if (rules.length === 0) return null;

  const sourceLayer = resolveFileLayer(
    sourceFile,
    rules,
    domainArchetypes,
    indexedSourceArchetype,
  );
  if (!sourceLayer) return null;
  const sourceRule = rules.find((r) => r.layer === sourceLayer);
  if (!sourceRule?.forbidden_imports?.length) return null;

  const matchedPattern = sourceRule.forbidden_imports.find((pat) =>
    matchesImportPattern(target, pat),
  );
  if (!matchedPattern) return null;

  return {
    file: sourceFile,
    line,
    source_domain: sourceDomain,
    target_domain: targetDomain ?? "external",
    imported_target: target,
    rule: "forbidden_layer_import",
    message: `Layer '${sourceLayer}' in domain '${sourceDomain}' is forbidden from importing '${target}' (matched rule '${matchedPattern}').`,
  };
}

/** Check intra-domain layer-to-layer rules (allowed_layers / forbidden_layers) for resolved target files. */
export function evaluateIntraDomainLayerViolation(params: {
  sourceFile: string;
  sourceDomain: string;
  line: number;
  target: string;
  rules: readonly LayerRule[];
  resolution: ImportResolution;
  domainArchetypes?: Record<string, string>;
  getIndexedArchetype?: (path: string) => string | undefined;
}): BoundaryViolation | null {
  const {
    sourceFile,
    sourceDomain,
    line,
    target,
    rules,
    resolution,
    domainArchetypes,
    getIndexedArchetype,
  } = params;
  if (rules.length === 0) return null;

  const sourceLayer = resolveFileLayer(
    sourceFile,
    rules,
    domainArchetypes,
    getIndexedArchetype?.(sourceFile),
  );
  if (!sourceLayer) return null;
  const sourceRule = rules.find((r) => r.layer === sourceLayer);
  if (!sourceRule) return null;

  const hasForbidden = Boolean(sourceRule.forbidden_layers?.length);
  const hasAllowed = sourceRule.allowed_layers !== undefined;
  if (!hasForbidden && !hasAllowed) return null;

  const targetFiles = resolution.targets.flatMap((t) =>
    t.kind === "file" ? t.files : [],
  );
  for (const targetFile of targetFiles) {
    if (normalizePosix(targetFile) === normalizePosix(sourceFile)) continue;
    const targetLayer = resolveFileLayer(
      targetFile,
      rules,
      domainArchetypes,
      getIndexedArchetype?.(targetFile),
    );
    if (!targetLayer || targetLayer === sourceLayer) continue;

    if (sourceRule.forbidden_layers?.includes(targetLayer)) {
      return {
        file: sourceFile,
        line,
        source_domain: sourceDomain,
        target_domain: sourceDomain,
        imported_target: target,
        rule: "layer_violation",
        message: `Layer violation in '${sourceDomain}': '${sourceLayer}' (${sourceFile}) cannot depend on '${targetLayer}' (${targetFile}).`,
      };
    }

    if (
      sourceRule.allowed_layers &&
      !sourceRule.allowed_layers.includes(targetLayer)
    ) {
      return {
        file: sourceFile,
        line,
        source_domain: sourceDomain,
        target_domain: sourceDomain,
        imported_target: target,
        rule: "layer_violation",
        message: `Layer violation in '${sourceDomain}': '${sourceLayer}' (${sourceFile}) may only depend on [${sourceRule.allowed_layers.join(", ")}], not '${targetLayer}' (${targetFile}).`,
      };
    }
  }

  return null;
}
