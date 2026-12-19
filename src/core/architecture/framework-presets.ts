import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const LARAVEL_ENTRYPOINT_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:^|\/)app\/Console\/Commands\//i,
  /(?:^|\/)database\/(?:migrations|seeders|factories)\//i,
  /(?:^|\/)app\/Policies\//i,
  /(?:^|\/)app\/Http\/Middleware\//i,
  /(?:^|\/)app\/Exceptions\/(?:ExceptionRegistrar|Handler)\.php$/i,
];

/**
 * Detect whether a workspace root is a Laravel project by checking for `artisan`
 * or `laravel/framework` in `composer.json`.
 */
export function detectLaravelProject(projectRoot: string): boolean {
  if (!projectRoot) return false;
  if (existsSync(join(projectRoot, "artisan"))) return true;
  const composerPath = join(projectRoot, "composer.json");
  if (!existsSync(composerPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(composerPath, "utf-8")) as {
      require?: Record<string, unknown>;
    };
    return Boolean(parsed.require && "laravel/framework" in parsed.require);
  } catch {
    return false;
  }
}

/**
 * Return true when a repository-relative path matches a dynamic Laravel
 * entrypoint invoked by the framework container/kernel rather than static imports.
 */
export function isLaravelFrameworkEntrypoint(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return LARAVEL_ENTRYPOINT_PATTERNS.some((rx) => rx.test(normalized));
}

/**
 * Return true when a Laravel project registers a global exception handler via
 * `app/Exceptions/ExceptionRegistrar.php`, `app/Exceptions/Handler.php`, or
 * `withExceptions(` in `bootstrap/app.php`.
 */
export function hasLaravelGlobalExceptionHandler(projectRoot: string): boolean {
  if (!projectRoot) return false;
  if (existsSync(join(projectRoot, "app/Exceptions/ExceptionRegistrar.php"))) {
    return true;
  }
  if (existsSync(join(projectRoot, "app/Exceptions/Handler.php"))) {
    return true;
  }
  const bootstrapApp = join(projectRoot, "bootstrap/app.php");
  if (!existsSync(bootstrapApp)) return false;
  try {
    const text = readFileSync(bootstrapApp, "utf-8");
    return /\bwithExceptions\s*\(/.test(text);
  } catch {
    return false;
  }
}
