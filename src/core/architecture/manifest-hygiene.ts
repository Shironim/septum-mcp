import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SeptumRepository } from "../database/repository.ts";
import { getLanguageCapability } from "../parser/language-registry.ts";

export interface UnusedManifestDependency {
  manifest: string;
  ecosystem: "npm" | "go" | "python" | "rust" | "php";
  package_name: string;
}

function normalizePythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "_");
}

function parsePackageJsonDeps(
  projectRoot: string,
  externalTargets: ReadonlySet<string>,
): UnusedManifestDependency[] {
  const pkgPath = join(projectRoot, "package.json");
  if (!existsSync(pkgPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      dependencies?: Record<string, string>;
      scripts?: Record<string, string>;
      bin?: string | Record<string, string>;
    };
    const deps = raw.dependencies ?? {};
    const scriptText = Object.values(raw.scripts ?? {}).join(" ");
    const results: UnusedManifestDependency[] = [];

    for (const pkg of Object.keys(deps)) {
      if (pkg.startsWith("@types/")) continue;
      // Check exact match or subpath import (e.g. "pkg/sub" or "@scope/pkg/sub")
      let used = false;
      for (const target of externalTargets) {
        if (target === pkg || target.startsWith(`${pkg}/`)) {
          used = true;
          break;
        }
      }
      if (
        !used &&
        scriptText &&
        new RegExp(
          `(?:^|\\s|/)${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`,
        ).test(scriptText)
      ) {
        used = true;
      }
      if (!used) {
        results.push({
          manifest: "package.json",
          ecosystem: "npm",
          package_name: pkg,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

function parseGoModDeps(
  projectRoot: string,
  externalTargets: ReadonlySet<string>,
): UnusedManifestDependency[] {
  const goModPath = join(projectRoot, "go.mod");
  if (!existsSync(goModPath)) return [];
  try {
    const text = readFileSync(goModPath, "utf-8");
    const requires = new Set<string>();
    let inBlock = false;
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("//")) continue;
      if (line.startsWith("require (")) {
        inBlock = true;
        continue;
      }
      if (inBlock && line === ")") {
        inBlock = false;
        continue;
      }
      if (line.includes("// indirect")) continue;
      const match = inBlock
        ? /^([A-Za-z0-9._~/-]+)\s+v\S+/.exec(line)
        : /^require\s+([A-Za-z0-9._~/-]+)\s+v\S+/.exec(line);
      if (match?.[1]) {
        requires.add(match[1]);
      }
    }

    const results: UnusedManifestDependency[] = [];
    for (const mod of requires) {
      let used = false;
      for (const target of externalTargets) {
        if (target === mod || target.startsWith(`${mod}/`)) {
          used = true;
          break;
        }
      }
      if (!used) {
        results.push({
          manifest: "go.mod",
          ecosystem: "go",
          package_name: mod,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

function parsePyprojectDeps(
  projectRoot: string,
  externalTargets: ReadonlySet<string>,
): UnusedManifestDependency[] {
  const pyPath = join(projectRoot, "pyproject.toml");
  if (!existsSync(pyPath)) return [];
  try {
    const text = readFileSync(pyPath, "utf-8");
    const depsBlock =
      /\[project\][\s\S]*?\bdependencies\s*=\s*\[([\s\S]*?)\]/.exec(text);
    if (!depsBlock?.[1]) return [];

    const normalizedTargets = new Set<string>();
    for (const target of externalTargets) {
      const rootMod = target.split(".")[0];
      if (rootMod) normalizedTargets.add(normalizePythonName(rootMod));
    }

    const results: UnusedManifestDependency[] = [];
    const itemRegex = /["']([A-Za-z0-9][A-Za-z0-9._-]*)/g;
    let match: RegExpExecArray | null;
    while ((match = itemRegex.exec(depsBlock[1])) !== null) {
      const pkg = match[1];
      if (!pkg) continue;
      const norm = normalizePythonName(pkg);
      const strippedPrefix = norm.replace(/^(?:python_|py_|py)/, "");
      if (
        !normalizedTargets.has(norm) &&
        (!strippedPrefix || !normalizedTargets.has(strippedPrefix))
      ) {
        results.push({
          manifest: "pyproject.toml",
          ecosystem: "python",
          package_name: pkg,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

function parseCargoDeps(
  projectRoot: string,
  externalTargets: ReadonlySet<string>,
): UnusedManifestDependency[] {
  const cargoPath = join(projectRoot, "Cargo.toml");
  if (!existsSync(cargoPath)) return [];
  try {
    const text = readFileSync(cargoPath, "utf-8");
    const section = /\[dependencies\]([\s\S]*?)(?:\n\[|$)/.exec(text);
    if (!section?.[1]) return [];

    const normalizedTargets = new Set<string>();
    for (const target of externalTargets) {
      const crate = target.split("::")[0];
      if (crate) normalizedTargets.add(crate.replace(/-/g, "_"));
    }

    const results: UnusedManifestDependency[] = [];
    for (const rawLine of section[1].split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const m = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
      if (!m?.[1]) continue;
      const crate = m[1];
      if (!normalizedTargets.has(crate.replace(/-/g, "_"))) {
        results.push({
          manifest: "Cargo.toml",
          ecosystem: "rust",
          package_name: crate,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

function loadComposerPsr4Map(
  projectRoot: string,
): Map<string, string[]> | null {
  const installedPath = join(
    projectRoot,
    "vendor",
    "composer",
    "installed.json",
  );
  if (!existsSync(installedPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(installedPath, "utf-8")) as
      | Array<{
          name?: string;
          autoload?: { "psr-4"?: Record<string, unknown> };
        }>
      | {
          packages?: Array<{
            name?: string;
            autoload?: { "psr-4"?: Record<string, unknown> };
          }>;
        };
    const packages = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.packages)
        ? parsed.packages
        : null;
    if (!packages) return null;

    const psr4ByPackage = new Map<string, string[]>();
    for (const pkg of packages) {
      if (!pkg?.name) continue;
      const psr4 = pkg.autoload?.["psr-4"];
      if (!psr4 || typeof psr4 !== "object") continue;
      const prefixes = Object.keys(psr4)
        .map((ns) => ns.toLowerCase().replace(/\\/g, "/").replace(/^\/+/, ""))
        .filter(Boolean);
      if (prefixes.length > 0) {
        psr4ByPackage.set(pkg.name.toLowerCase(), prefixes);
      }
    }
    return psr4ByPackage;
  } catch {
    return null;
  }
}

function parseComposerDeps(
  projectRoot: string,
  externalTargets: ReadonlySet<string>,
): UnusedManifestDependency[] {
  const composerPath = join(projectRoot, "composer.json");
  if (!existsSync(composerPath)) return [];
  // Without vendor/composer/installed.json PSR-4 metadata, vendor/package names cannot be reliably matched against PHP namespaces.
  const psr4ByPackage = loadComposerPsr4Map(projectRoot);
  if (!psr4ByPackage) return [];

  try {
    const raw = JSON.parse(readFileSync(composerPath, "utf-8")) as {
      require?: Record<string, string>;
    };
    const reqs = raw.require ?? {};
    const lowerTargets = [...externalTargets].map((t) =>
      t.toLowerCase().replace(/\\/g, "/").replace(/^\/+/, ""),
    );
    const results: UnusedManifestDependency[] = [];

    for (const pkg of Object.keys(reqs)) {
      if (pkg === "php" || pkg.startsWith("ext-") || pkg.startsWith("lib-"))
        continue;
      const lowerPkg = pkg.toLowerCase();
      const prefixes = psr4ByPackage.get(lowerPkg);
      if (!prefixes || prefixes.length === 0) continue;

      const used = prefixes.some((prefix) => {
        const prefixWithoutSlash = prefix.replace(/\/+$/, "");
        return lowerTargets.some(
          (t) => t === prefixWithoutSlash || t.startsWith(prefix),
        );
      });
      if (!used) {
        results.push({
          manifest: "composer.json",
          ecosystem: "php",
          package_name: pkg,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Detect runtime dependencies declared in project manifests that are never imported
 * in the indexed external dependency graph.
 * When `indexedFiles` is provided, each ecosystem manifest is audited only if at
 * least one file of that ecosystem is indexed.
 */
function hasPartialWorkspaceCoverage(repo: SeptumRepository): boolean {
  for (const key of ["uncovered_files", "unsupported_files", "skipped_files"]) {
    const raw = repo.getMeta(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function analyzeUnusedManifestDependencies(
  repo: SeptumRepository,
  projectRoot: string,
  indexedFiles?: ReadonlyArray<{ path: string }>,
  options?: { includeManifestDeps?: boolean },
): UnusedManifestDependency[] {
  if (options?.includeManifestDeps === false) return [];
  if (hasPartialWorkspaceCoverage(repo)) return [];

  const externalTargets = new Set<string>();
  for (const dep of repo.getAllDependenciesWithDomains()) {
    if (dep.is_external) {
      externalTargets.add(dep.target.trim());
    }
  }
  if (externalTargets.size === 0) return [];

  const filterByEcosystem = indexedFiles !== undefined;
  const ecosystems = new Set<string>();
  if (indexedFiles) {
    for (const file of indexedFiles) {
      const langId = getLanguageCapability(file.path)?.id;
      if (langId) ecosystems.add(langId);
    }
  }

  const hasJsTs =
    !filterByEcosystem ||
    ecosystems.has("javascript") ||
    ecosystems.has("typescript");
  const hasGo = !filterByEcosystem || ecosystems.has("go");
  const hasPython = !filterByEcosystem || ecosystems.has("python");
  const hasRust = !filterByEcosystem || ecosystems.has("rust");
  const hasPhp = !filterByEcosystem || ecosystems.has("php");

  return [
    ...(hasJsTs ? parsePackageJsonDeps(projectRoot, externalTargets) : []),
    ...(hasGo ? parseGoModDeps(projectRoot, externalTargets) : []),
    ...(hasPython ? parsePyprojectDeps(projectRoot, externalTargets) : []),
    ...(hasRust ? parseCargoDeps(projectRoot, externalTargets) : []),
    ...(hasPhp ? parseComposerDeps(projectRoot, externalTargets) : []),
  ];
}
