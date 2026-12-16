import type { DomainConfig } from "../../types/index.ts";
import type { SeptumRepository } from "../database/repository.ts";
import {
  assertUniqueDomainRoots,
  domainNameKey,
  domainRootIdentity,
} from "../config/domain-ownership.ts";
import type { DiscoveredProjectTopology } from "./topology-detector.ts";

export function persistDiscoveredTopology(
  repo: SeptumRepository,
  topology: DiscoveredProjectTopology,
  projectRoot: string = process.cwd(),
  forceResetPolicies: boolean = false,
): Record<string, DomainConfig> {
  assertUniqueDomainRoots(
    Object.fromEntries(
      repo
        .getAllDomains()
        .map((domain) => [domain.name, { root: domain.root_path }]),
    ),
    projectRoot,
  );

  for (const [name, config] of Object.entries(topology.domains)) {
    const existing = repo.domains.getDomainByName(name);
    if (!existing || forceResetPolicies) {
      const identity = domainRootIdentity(config.root, projectRoot);
      const owner = repo
        .getAllDomains()
        .find(
          (domain) =>
            domainRootIdentity(domain.root_path, projectRoot) === identity &&
            domainNameKey(domain.name) !== domainNameKey(name),
        );
      // Inference must not create an alias for an explicitly registered owner.
      if (owner && !existing) continue;
      repo.domains.upsertDomain(name, config, projectRoot);
    }
  }

  if (forceResetPolicies) {
    repo.domains.pruneDomainsNotIn(Object.keys(topology.domains));
  }

  return persistMacroMetadata(repo, topology);
}

function persistMacroMetadata(
  repo: SeptumRepository,
  topology: DiscoveredProjectTopology,
): Record<string, DomainConfig> {
  repo.setMeta("project_type", topology.projectType);
  repo.setMeta("architecture_style", topology.architectureStyle);
  repo.setMeta("framework", topology.framework);
  repo.setMeta("language", topology.language);
  repo.setMeta("scanned_folders", JSON.stringify(topology.scanned_folders));
  repo.setMeta("ignored_folders", JSON.stringify(topology.ignored_folders));

  const allRecords = repo.domains.getAllDomains();
  repo.setMeta(
    "macro_summary",
    JSON.stringify({
      projectType: topology.projectType,
      framework: topology.framework,
      architectureStyle: topology.architectureStyle,
      domainsCount: allRecords.length,
      domains: allRecords.map((r) => r.name),
      scannedFolders: topology.scanned_folders,
      ignoredFolders: topology.ignored_folders,
    }),
  );

  const result: Record<string, DomainConfig> = {};
  for (const record of allRecords) {
    const parsedLayerPolicy = record.layer_policy_json
      ? JSON.parse(record.layer_policy_json)
      : undefined;
    result[record.name] = {
      root: record.root_path,
      ...(record.role && record.role !== "module" ? { role: record.role } : {}),
      allowed_dependencies: JSON.parse(record.allowed_deps_json || "[]"),
      forbidden_dependencies: JSON.parse(record.forbidden_deps_json || "[]"),
      archetypes: JSON.parse(record.archetypes_json || "{}"),
      ...(Array.isArray(parsedLayerPolicy) && parsedLayerPolicy.length > 0
        ? { layer_policy: parsedLayerPolicy }
        : {}),
    };
  }

  return result;
}
