import { existsSync, statSync, type Stats } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import type { IngestionRepository } from "./types.ts";
import { SyncConflictError } from "../errors.ts";
import {
  isPathContained,
  resolveWorkspaceRoot,
} from "../resolver/path-resolver.ts";
import { RESOURCE_LIMITS } from "../resources/limits.ts";
import {
  readSourceFile,
  SourceFileLimitError,
  sourceObservationsCurrent,
  type SourceReadFingerprint,
} from "../resources/source-files.ts";
import {
  scanSourceFiles,
  type SourceInventory,
} from "../resources/source-inventory.ts";
import { computeContentHash } from "./hasher.ts";
import type { IngestionProgressEvent } from "./types.ts";

export function countLines(content: string): number {
  let count = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10) count++;
  }
  return count;
}

export function resolveEffectiveWorkspaceRoot(
  customWorkspaceRoot: string | undefined,
  config: ValidatedSeptumConfig,
  domainRoot: string,
): string {
  if (customWorkspaceRoot) {
    return customWorkspaceRoot;
  }
  const settings = config.settings as Record<string, unknown> | undefined;
  if (
    typeof settings?.workspace_root === "string" &&
    settings.workspace_root.trim()
  ) {
    return resolve(settings.workspace_root);
  }
  if (config.settings.db_path && config.settings.db_path !== ":memory:") {
    const dbDir = dirname(resolve(config.settings.db_path));
    const candidate = basename(dbDir) === ".septum" ? dirname(dbDir) : dbDir;
    const absDomainRoot = isAbsolute(domainRoot)
      ? domainRoot
      : resolve(candidate, domainRoot);
    if (absDomainRoot.startsWith(candidate)) {
      return candidate;
    }
  }
  return resolveWorkspaceRoot();
}

export function assignDomainPrefixMap(
  config: ValidatedSeptumConfig,
  projectRoot: string,
  domainNames: string[],
  customWorkspaceRoot?: string,
): Map<string, string> | null {
  const prefixToDomain = new Map<string, string>();
  for (const domainName of domainNames) {
    const domainCfg = config.domains[domainName];
    if (!domainCfg) continue;
    const wsRoot = resolveEffectiveWorkspaceRoot(
      customWorkspaceRoot,
      config,
      domainCfg.root,
    );
    if (wsRoot !== projectRoot || !isPathContained(domainCfg.root, wsRoot))
      return null;
    const relPrefix = relative(wsRoot, resolve(wsRoot, domainCfg.root)).replace(
      /\\/g,
      "/",
    );
    prefixToDomain.set(relPrefix, domainName);
  }
  return prefixToDomain;
}

export function lookupOwningDomain(
  relPath: string,
  prefixToDomain: ReadonlyMap<string, string>,
): string | undefined {
  let owner = prefixToDomain.get(relPath);
  if (owner) return owner;
  let dir = relPath;
  while (true) {
    const slash = dir.lastIndexOf("/");
    if (slash === -1) return prefixToDomain.get("");
    dir = dir.slice(0, slash);
    owner = prefixToDomain.get(dir);
    if (owner) return owner;
  }
}

export interface WorkspaceScanPartition {
  initialScan: SourceInventory;
  initialStats: Map<string, Stats>;
  initialEntries: Array<{ fullPath: string; relPath: string }>;
  inventory: string[];
  entriesByDomain: Map<string, Array<{ fullPath: string; relPath: string }>>;
  scanMs: number;
}

export function scanAndPartitionWorkspace(
  config: ValidatedSeptumConfig,
  projectRoot: string,
  domainNames: string[],
  customWorkspaceRoot: string | undefined,
  options: {
    signal?: AbortSignal;
    onProgress?: (info: IngestionProgressEvent) => void;
  },
): WorkspaceScanPartition {
  options.onProgress?.({ phase: "scanning", status: "start", total: 0 });
  const scanStart = performance.now();
  const initialScan = scanSourceFiles(projectRoot, {
    ignorePatterns: config.settings.ignore_patterns,
    signal: options.signal,
  });
  const initialStats = new Map<string, Stats>();
  const initialEntries: Array<{ fullPath: string; relPath: string }> = [];
  const inventory = initialScan.files
    .map((fullPath) => {
      const relPath = relative(projectRoot, fullPath).replace(/\\/g, "/");
      const stat = statSync(fullPath);
      initialStats.set(fullPath, stat);
      initialEntries.push({ fullPath, relPath });
      return `${relPath}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
    })
    .sort();
  const scanMs = performance.now() - scanStart;
  options.onProgress?.({
    phase: "scanning",
    status: "done",
    total: initialEntries.length,
  });

  const prefixToDomain = new Map<string, string>();
  for (const domainName of domainNames) {
    const domainCfg = config.domains[domainName];
    if (!domainCfg) continue;
    const wsRoot = resolveEffectiveWorkspaceRoot(
      customWorkspaceRoot,
      config,
      domainCfg.root,
    );
    if (wsRoot !== projectRoot || !isPathContained(domainCfg.root, wsRoot))
      continue;
    const relPrefix = relative(wsRoot, resolve(wsRoot, domainCfg.root)).replace(
      /\\/g,
      "/",
    );
    prefixToDomain.set(relPrefix, domainName);
  }

  const entriesByDomain = new Map<
    string,
    Array<{ fullPath: string; relPath: string }>
  >();
  for (const entry of initialEntries) {
    const owner = lookupOwningDomain(entry.relPath, prefixToDomain);
    if (owner) {
      let bucket = entriesByDomain.get(owner);
      if (!bucket) {
        bucket = [];
        entriesByDomain.set(owner, bucket);
      }
      bucket.push(entry);
    }
  }

  return {
    initialScan,
    initialStats,
    initialEntries,
    inventory,
    entriesByDomain,
    scanMs,
  };
}

export function collectDomainFiles(
  dir: string,
  workspaceRoot: string,
  ignorePatterns: string[],
  childDomainRoots: string[] = [],
  signal?: AbortSignal,
): Array<{ fullPath: string; relPath: string }> {
  return scanSourceFiles(workspaceRoot, {
    directory: dir,
    ignorePatterns,
    excludeRoots: childDomainRoots,
    signal,
  }).files.map((fullPath) => ({
    fullPath,
    relPath: relative(workspaceRoot, fullPath).replace(/\\/g, "/"),
  }));
}

export async function computeSemanticRevisionState(
  repo: Pick<IngestionRepository, "getMeta">,
  projectRoot: string,
  config: ValidatedSeptumConfig,
  inventory: string[],
  options: { verifyContent?: boolean; signal?: AbortSignal },
): Promise<{
  semanticRevision: string;
  inventoryRevision: string;
  semanticInputChanged: boolean;
}> {
  const topologyInputs = [
    "package.json",
    "composer.json",
    "nest-cli.json",
    "go.mod",
    "artisan",
    "tsconfig.json",
  ].map((file) => {
    const target = join(projectRoot, file);
    return existsSync(target) ? readSourceFile(target) : "";
  });
  const semanticRevision = computeContentHash(
    JSON.stringify([config.domains, topologyInputs]),
  );
  const inventoryRevision = computeContentHash(JSON.stringify(inventory));
  const priorInputs: SourceReadFingerprint[] = JSON.parse(
    repo.getMeta("semantic_inputs") || "[]",
  );
  let semanticInputChanged = !sourceObservationsCurrent(
    projectRoot,
    JSON.parse(
      repo.getMeta("semantic_observations") || '{"paths":[],"directories":[]}',
    ),
  );
  for (
    let index = 0;
    index < priorInputs.length && !semanticInputChanged;
    index++
  ) {
    if (index % RESOURCE_LIMITS.batchFiles === 0) {
      await new Promise<void>((done) => setTimeout(done, 0));
      options.signal?.throwIfAborted();
    }
    const input = priorInputs[index];
    if (!input) continue;
    const file = resolve(projectRoot, input.path);
    if (!existsSync(file)) {
      semanticInputChanged = true;
      break;
    }
    const stat = statSync(file);
    if (stat.size !== input.size || stat.mtimeMs !== input.mtime) {
      semanticInputChanged = true;
      break;
    }
    if (!options.verifyContent) continue;
    try {
      semanticInputChanged =
        computeContentHash(readSourceFile(file)) !== input.hash;
    } catch (error) {
      if (error instanceof SourceFileLimitError) {
        semanticInputChanged = input.hash !== "file_too_large";
      } else {
        throw error;
      }
    }
    if (semanticInputChanged) break;
  }
  return { semanticRevision, inventoryRevision, semanticInputChanged };
}

export function verifyWorkspaceStability(
  projectRoot: string,
  config: ValidatedSeptumConfig,
  initialStats: ReadonlyMap<string, Stats>,
  ingestedFullPaths: ReadonlySet<string>,
  signal?: AbortSignal,
): void {
  const endScan = scanSourceFiles(projectRoot, {
    ignorePatterns: config.settings.ignore_patterns,
    signal,
  });
  if (
    endScan.files.length !== initialStats.size ||
    endScan.files.some((fullPath) => !initialStats.has(fullPath))
  ) {
    throw new SyncConflictError(
      "Source changed during synchronization: workspace inventory changed. Run sync again after the files stop changing.",
    );
  }
  for (const fullPath of ingestedFullPaths) {
    const initialStat = initialStats.get(fullPath);
    if (!initialStat) continue;
    let endStat: Stats;
    try {
      endStat = statSync(fullPath);
    } catch {
      throw new SyncConflictError(
        "Source changed during synchronization: workspace inventory changed. Run sync again after the files stop changing.",
      );
    }
    if (
      endStat.size !== initialStat.size ||
      endStat.mtimeMs !== initialStat.mtimeMs ||
      endStat.ctimeMs !== initialStat.ctimeMs ||
      endStat.ino !== initialStat.ino
    ) {
      throw new SyncConflictError(
        "Source changed during synchronization: workspace inventory changed. Run sync again after the files stop changing.",
      );
    }
  }
}
