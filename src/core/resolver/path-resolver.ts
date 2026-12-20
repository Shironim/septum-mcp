import { existsSync, statSync, realpathSync } from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from "node:path";

export const PROJECT_ROOT_MARKERS = [
  "package.json",
  "composer.json",
  "go.mod",
  "pyproject.toml",
  "Cargo.toml",
  ".git",
  ".septum",
  "pnpm-workspace.yaml",
  "lerna.json",
  "tsconfig.json",
  "jsconfig.json",
];

/**
 * Normalizes and canonicalizes a path for cross-platform consistency.
 * On Windows, uppercases drive letters (e.g. "c:\" -> "C:\") to eliminate map lookup misses.
 */
function canonicalizePath(targetPath: string): string {
  if (!targetPath || typeof targetPath !== "string") {
    return targetPath;
  }
  let abs = normalize(resolve(targetPath));
  try {
    if (existsSync(abs)) abs = realpathSync(abs);
  } catch {
    /* Keep lexical paths for missing or inaccessible files. */
  }
  if (process.platform === "win32") {
    abs = abs.replace(/^[a-zA-Z]:/, (m) => m.toUpperCase());
  }
  return abs;
}

/** @deprecated No-op: global workspace root caching was removed to prevent cross-session root leakage. */
export function setLastKnownProjectRoot(_root: string): void {
  // Intentionally a no-op to prevent cross-session workspace root races.
}

/** @deprecated Always returns undefined: global workspace root caching was removed. */
export function getLastKnownProjectRoot(): string | undefined {
  return undefined;
}

/**
 * Checks whether a given directory is an MCP host / IDE installation directory
 * (e.g. Antigravity Electron install directory) rather than a user project codebase.
 */
export function isAppHostDirectory(dirPath: string): boolean {
  try {
    const norm = dirPath.toLowerCase().replace(/\\/g, "/");
    if (
      norm.includes("/antigravity") ||
      norm.includes("/appdata/local/programs/antigravity")
    ) {
      // Check if it has Electron app runtime signatures
      if (
        existsSync(join(dirPath, "resources", "app.asar")) ||
        existsSync(join(dirPath, "resources", "app.asar.unpacked")) ||
        existsSync(join(dirPath, "locales"))
      ) {
        return true;
      }
    }
  } catch {
    // Ignore error
  }
  return false;
}

/**
 * Discovers the project root directory by walking up looking for marker files.
 */
export function findProjectRoot(fromPath: string): string {
  try {
    let dir = resolve(fromPath);

    if (existsSync(dir)) {
      const stat = statSync(dir);
      if (!stat.isDirectory()) {
        dir = dirname(dir);
      }
    } else {
      dir = dirname(dir);
    }

    let current = dir;
    while (true) {
      // Don't treat an app host directory as a project root
      if (!isAppHostDirectory(current)) {
        for (const marker of PROJECT_ROOT_MARKERS) {
          if (existsSync(join(current, marker))) {
            return canonicalizePath(current);
          }
        }
      }

      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // Filesystem traversal error fallback
  }

  return canonicalizePath(
    existsSync(fromPath) && statSync(fromPath).isDirectory()
      ? fromPath
      : dirname(resolve(fromPath)),
  );
}

/**
 * Ergonomically resolves the active workspace root:
 * 1. Explicit pathHint (if provided and valid).
 * 2. SEPTUM_WORKSPACE_ROOT / WORKSPACE_ROOT environment variable.
 * 3. findProjectRoot from process.cwd() (if not an app host directory).
 */
export function resolveWorkspaceRoot(pathHint?: string): string {
  if (pathHint && typeof pathHint === "string" && pathHint.trim()) {
    const trimmed = pathHint.trim();
    const unquoted = trimmed.replace(/^['"]|['"]$/g, "");
    const literalPath = resolve(trimmed);
    // Keep an existing literal path before accepting shell-style quoting.
    const absHint =
      unquoted !== trimmed && !existsSync(literalPath)
        ? resolve(unquoted)
        : literalPath;
    const candidate =
      existsSync(absHint) && statSync(absHint).isDirectory()
        ? canonicalizePath(absHint)
        : findProjectRoot(absHint);
    if (candidate && existsSync(candidate) && !isAppHostDirectory(candidate)) {
      return candidate;
    }
  }

  const envRoot =
    process.env.SEPTUM_WORKSPACE_ROOT || process.env.WORKSPACE_ROOT;
  if (envRoot && existsSync(envRoot) && !isAppHostDirectory(envRoot)) {
    return canonicalizePath(envRoot);
  }

  const cwd = process.cwd();
  if (!isAppHostDirectory(cwd)) {
    return findProjectRoot(cwd);
  }

  return canonicalizePath(cwd);
}

/**
 * Verifies that candidatePath is strictly contained within workspaceRoot.
 * Resolves symlinks (realpath) if the path exists, and checks ancestor realpath if not yet created.
 */
export function isPathContained(
  candidatePath: string,
  workspaceRoot: string,
): boolean {
  if (!candidatePath || !workspaceRoot) return false;
  try {
    const canonicalWorkspace = canonicalizePath(workspaceRoot);
    const resolvedTarget = isAbsolute(candidatePath)
      ? normalize(candidatePath)
      : resolve(canonicalWorkspace, candidatePath);

    // Lexical containment
    const relLexical = relative(canonicalWorkspace, resolvedTarget).replace(
      /\\/g,
      "/",
    );
    if (
      relLexical === ".." ||
      relLexical.startsWith("../") ||
      isAbsolute(relLexical)
    ) {
      return false;
    }

    // Realpath / symlink containment
    if (existsSync(resolvedTarget)) {
      const realTarget = realpathSync(resolvedTarget);
      const relReal = relative(canonicalWorkspace, realTarget).replace(
        /\\/g,
        "/",
      );
      if (
        relReal === ".." ||
        relReal.startsWith("../") ||
        isAbsolute(relReal)
      ) {
        return false;
      }
    } else {
      let cur = dirname(resolvedTarget);
      while (!existsSync(cur)) {
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
      if (existsSync(cur)) {
        const realCur = realpathSync(cur);
        const relCur = relative(canonicalWorkspace, realCur).replace(
          /\\/g,
          "/",
        );
        if (relCur === ".." || relCur.startsWith("../") || isAbsolute(relCur)) {
          return false;
        }
      }
    }

    return true;
  } catch {
    return false;
  }
}

export function assertPathContained(
  candidatePath: string,
  workspaceRoot: string,
  contextDescription = "Path",
): void {
  if (!isPathContained(candidatePath, workspaceRoot)) {
    throw new Error(
      `${contextDescription} '${candidatePath}' escapes workspace boundary '${workspaceRoot}'.`,
    );
  }
}

const SAFE_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

/** Returns true for VCS internals (`.git/**`) and credential-bearing `.env*` files. */
export function isSensitiveSourcePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const segments = normalized.toLowerCase().split("/");
  if (segments.includes(".git")) return true;
  const base = segments[segments.length - 1] ?? "";
  if (base === ".env") return true;
  if (base.startsWith(".env.") && !SAFE_ENV_TEMPLATES.has(base)) return true;
  return false;
}

export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
