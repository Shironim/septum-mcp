import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { SeptumRepository } from "../database/repository.ts";
import {
  getEffectiveLayerRules,
  resolveFileLayer,
} from "../boundary/layer-policy.ts";
import { getLanguageAdapter } from "../parser/language-ports.ts";
import { getLanguageCapability } from "../parser/language-registry.ts";
import type { NavigationFile } from "../../types/index.ts";
import {
  KNOWN_CONCRETE_INFRA_TYPES,
  type DipAuditSummary,
  type DipBindingFinding,
} from "./dip-types.ts";
import type { AuditFileCache } from "./audit-cache.ts";

export type { DipAuditSummary, DipBindingFinding };

/** Inspect supported typed/annotated language files for DIP compliance (interface/trait/protocol vs concrete struct/class bindings). */
export async function analyzeDipCompliance(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  projectRoot: string,
  files: readonly NavigationFile[],
  cache?: AuditFileCache,
): Promise<DipAuditSummary> {
  const symbolIndex = new Map<
    string,
    Array<{ name: string; kind: string; file: string; domain: string }>
  >();
  const domainByFile = new Map<string, string>();
  const archetypeByFile = new Map<string, string>();

  for (const f of files) {
    domainByFile.set(f.path, f.domain);
    archetypeByFile.set(f.path, f.archetype);
  }

  for (const sym of repo.symbols.getAllSymbolsWithFiles()) {
    const filePath = sym.file_path ?? "";
    const adapter = getLanguageAdapter(filePath);
    const effectiveKind = adapter?.isInterfaceSymbol?.(sym.kind, sym.signature)
      ? "interface"
      : sym.kind;
    if (
      effectiveKind !== "interface" &&
      effectiveKind !== "struct" &&
      effectiveKind !== "class"
    )
      continue;
    const domain = domainByFile.get(filePath) ?? "root";
    const list = symbolIndex.get(sym.name) ?? [];
    list.push({ name: sym.name, kind: effectiveKind, file: filePath, domain });
    symbolIndex.set(sym.name, list);
  }

  const languagesInspected = new Set<string>();
  const concreteFindings: DipBindingFinding[] = [];
  const layerStats = new Map<string, { iface: number; concrete: number }>();
  let interfaceCount = 0;
  let concreteCount = 0;

  const bumpLayer = (layer: string, isInterface: boolean) => {
    const stat = layerStats.get(layer) ?? { iface: 0, concrete: 0 };
    if (isInterface) stat.iface += 1;
    else stat.concrete += 1;
    layerStats.set(layer, stat);
  };

  const GENERIC_TEST_DIR_PATTERN = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\//i;

  for (const file of files) {
    if (file.path.endsWith(".d.ts")) continue;
    const adapter = getLanguageAdapter(file.path);
    if (
      GENERIC_TEST_DIR_PATTERN.test(file.path) ||
      adapter?.isTestFile?.(file.path)
    )
      continue;
    const langId = adapter?.id ?? getLanguageCapability(file.path)?.id;
    const extractor = adapter?.extractDipBindings;
    if (!langId || !extractor) continue;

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

    languagesInspected.add(langId);

    const rawBindings = await extractor(file.path, content, cache);
    if (rawBindings.length === 0) continue;

    const layerRules = getEffectiveLayerRules(file.domain, config);
    const domainArchetypes = config.domains[file.domain]?.archetypes;
    const sourceLayer =
      resolveFileLayer(
        file.path,
        layerRules,
        domainArchetypes,
        file.archetype,
      ) ?? file.archetype;

    for (const binding of rawBindings) {
      const candidates = symbolIndex.get(binding.targetType) ?? [];
      const localMatch = candidates.find((c) => c.domain === file.domain);
      const bestMatch = localMatch ?? candidates[0];

      let classification: DipBindingFinding["classification"] | null = null;
      let targetFile: string | undefined;
      let targetDomain: string | undefined;

      if (bestMatch) {
        targetFile = bestMatch.file;
        targetDomain = bestMatch.domain;
        if (bestMatch.kind === "interface") {
          classification = "interface";
        } else if (bestMatch.kind === "struct" || bestMatch.kind === "class") {
          classification =
            bestMatch.domain === file.domain
              ? "concrete_local"
              : "concrete_cross_domain";
        }
      } else if (
        binding.isPointer ||
        KNOWN_CONCRETE_INFRA_TYPES.has(binding.targetType)
      ) {
        classification = "concrete_external";
      }

      if (!classification) continue;

      if (classification === "interface") {
        interfaceCount += 1;
        bumpLayer(sourceLayer, true);
        continue;
      }

      concreteCount += 1;
      bumpLayer(sourceLayer, false);

      let intraPackageLayerBypass = false;
      if (
        classification === "concrete_local" &&
        targetFile &&
        layerRules.length > 0
      ) {
        const targetLayer = resolveFileLayer(
          targetFile,
          layerRules,
          domainArchetypes,
          archetypeByFile.get(targetFile),
        );
        const sourceRule = layerRules.find((r) => r.layer === sourceLayer);
        if (
          targetLayer &&
          targetLayer !== sourceLayer &&
          sourceRule &&
          (sourceRule.forbidden_layers?.includes(targetLayer) ||
            (sourceRule.allowed_layers !== undefined &&
              !sourceRule.allowed_layers.includes(targetLayer)))
        ) {
          intraPackageLayerBypass = true;
        }
      }

      concreteFindings.push({
        file: file.path,
        domain: file.domain,
        layer: sourceLayer,
        line: binding.line,
        owner: binding.owner,
        member: binding.member,
        target_type: binding.rawType,
        classification,
        ...(targetFile ? { target_file: targetFile } : {}),
        ...(targetDomain ? { target_domain: targetDomain } : {}),
        ...(intraPackageLayerBypass
          ? { intra_package_layer_bypass: true }
          : {}),
      });
    }
  }

  const totalBindings = interfaceCount + concreteCount;
  const dipRatio =
    totalBindings > 0 ? Number((interfaceCount / totalBindings).toFixed(2)) : 1;

  const byLayer: DipAuditSummary["by_layer"] = [...layerStats.entries()]
    .map(([layer, stat]) => {
      const total = stat.iface + stat.concrete;
      return {
        layer,
        interface_count: stat.iface,
        concrete_count: stat.concrete,
        compliance_percent:
          total > 0 ? Math.round((stat.iface / total) * 100) : 100,
      };
    })
    .sort((a, b) => a.layer.localeCompare(b.layer));

  return {
    languages_inspected: [...languagesInspected].sort(),
    total_bindings: totalBindings,
    interface_bindings: interfaceCount,
    concrete_bindings: concreteCount,
    dip_compliance_ratio: dipRatio,
    by_layer: byLayer,
    concrete_findings: concreteFindings,
  };
}
