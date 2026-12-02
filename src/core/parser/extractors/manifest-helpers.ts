import * as fs from "node:fs";
import * as path from "node:path";
import { probeSourcePath, readOptionalSourceFile } from "../../resources/source-files.ts";

export function warnIfUnexpectedParserError(context: string, err: unknown): void {
  const errno = (err as NodeJS.ErrnoException | undefined)?.code;
  if (errno === "ENOENT" || errno === "ENOTDIR") return;
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[Septum Extractor] ${context}: ${msg}`);
}

export function readPackageJson(projectRoot: string): Record<string, any> | null {
  const manifestPath = path.join(projectRoot, "package.json");
  if (probeSourcePath(manifestPath) !== "file") return null;
  try {
    return JSON.parse(readOptionalSourceFile(manifestPath, "utf-8"));
  } catch (err: unknown) {
    warnIfUnexpectedParserError(`Failed to parse ${manifestPath}`, err);
    return null;
  }
}

export function hasPackageJsonDependency(projectRoot: string, depNames: string[]): boolean {
  const pkg = readPackageJson(projectRoot);
  if (!pkg) return false;
  return depNames.some(
    (name) => Boolean(pkg.dependencies?.[name] || pkg.devDependencies?.[name])
  );
}

export function hasWorkspacePackageDependency(
  projectRoot: string,
  depNames: string[],
  options: { subdirs?: string[]; workspaceGroups?: string[] } = {}
): boolean {
  if (hasPackageJsonDependency(projectRoot, depNames)) return true;
  for (const sub of options.subdirs ?? []) {
    if (hasPackageJsonDependency(path.join(projectRoot, sub), depNames)) return true;
  }
  for (const group of options.workspaceGroups ?? ["apps", "packages"]) {
    const groupDir = path.join(projectRoot, group);
    if (probeSourcePath(groupDir) === "directory") {
      try {
        for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
          if (entry.isDirectory() && hasPackageJsonDependency(path.join(groupDir, entry.name), depNames)) {
            return true;
          }
        }
      } catch {
        // Ignore unreadable sub-packages
      }
    }
  }
  return false;
}

const DEFAULT_TS_ENTRYPOINTS = ["src/index.ts", "src/app.ts", "index.ts", "app.ts", "src/server.ts"];

export function hasEntrypointImport(
  projectRoot: string,
  pkgName: string,
  entryFiles: string[] = DEFAULT_TS_ENTRYPOINTS
): boolean {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:from\\s*|require\\(\\s*)['"]${escaped}['"]`);
  for (const entry of entryFiles) {
    const file = path.join(projectRoot, entry);
    if (probeSourcePath(file) === "file" && pattern.test(readOptionalSourceFile(file))) {
      return true;
    }
  }
  return false;
}

export function hasComposerDependency(projectRoot: string, depNames: string[]): boolean {
  const composerJson = path.join(projectRoot, "composer.json");
  if (probeSourcePath(composerJson) !== "file") return false;
  try {
    const composer = JSON.parse(readOptionalSourceFile(composerJson, "utf-8"));
    const reqs = { ...(composer.require ?? {}), ...(composer["require-dev"] ?? {}) };
    return depNames.some((name) => Boolean(reqs[name]));
  } catch (err: unknown) {
    warnIfUnexpectedParserError(`Failed to parse ${composerJson}`, err);
    return false;
  }
}

export function anyFileContains(
  rootDir: string,
  relativePaths: string[],
  needles: string[],
  caseInsensitive = false
): boolean {
  for (const rel of relativePaths) {
    const fullPath = path.join(rootDir, rel);
    if (probeSourcePath(fullPath) !== "file") continue;
    try {
      const raw = readOptionalSourceFile(fullPath, "utf-8");
      const content = caseInsensitive ? raw.toLowerCase() : raw;
      if (needles.some((needle) => content.includes(needle))) {
        return true;
      }
    } catch (err: unknown) {
      warnIfUnexpectedParserError(`Failed to read ${fullPath}`, err);
    }
  }
  return false;
}
