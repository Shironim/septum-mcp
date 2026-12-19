import type { ArchetypeKind, ParsedFileAST } from "../../../types/index.ts";
import { SeptumTelemetry } from "../../telemetry/telemetry.ts";

export interface CodeExtractor {
  canHandle(filePath: string): boolean;
  extract(filePath: string, content: string): Promise<ParsedFileAST>;
}

export function warnIfUnexpectedParserError(
  context: string,
  err: unknown,
): void {
  const errno = (err as NodeJS.ErrnoException | undefined)?.code;
  if (errno === "ENOENT" || errno === "ENOTDIR") return;
  const msg = err instanceof Error ? err.message : String(err);
  SeptumTelemetry.recordSystemEvent({
    level: "WARN",
    component: "extractor",
    event: "parser_warning",
    fields: { context, message: msg.slice(0, 256) },
  });
}

export function detectArchetype(
  filePath: string,
  archetypesMap: Record<string, string>,
): ArchetypeKind {
  const normalized = filePath.replace(/\\/g, "/");

  // Check user-configured archetype glob patterns
  for (const [archetype, pattern] of Object.entries(archetypesMap)) {
    if (matchesSimpleGlob(normalized, pattern)) {
      return archetype as ArchetypeKind;
    }
  }

  // Built-in convention heuristics
  const lower = normalized.toLowerCase();
  if (
    /(?:^|\/)(?:tests?|__tests__)\/|(?:\.test\.|\.spec\.|_test\.go$|Test\.php$)/i.test(
      normalized,
    )
  ) {
    return "unknown";
  }
  const isFrontendUiOrComposable =
    /(?:^|\/)(?:composables|components|pages|layouts|stores|plugins|hooks)\//i.test(
      lower,
    ) ||
    /(?:^|\/)use[a-z0-9_]*controller\.[cm]?[jt]sx?$/i.test(lower) ||
    /\.(?:vue|svelte|astro)$/i.test(lower);
  if (
    lower.includes("middleware") ||
    lower.includes("cors_handler") ||
    lower.includes("asgi") ||
    lower.includes("wsgi")
  )
    return "middleware";
  if (
    !isFrontendUiOrComposable &&
    (lower.includes("controller") ||
      /(?:^|\/)handlers?\/|handler\.(?:go|ts|js|py|php)$/i.test(lower))
  )
    return "controller";
  if (
    lower.endsWith("views.py") ||
    (lower.includes("views/") && lower.endsWith(".py"))
  )
    return "controller";
  if (
    /(?:^|\/)(?:console\/)?commands?\//i.test(lower) ||
    /(?:^|\/)(?:tools?|use[-_]?cases?)\//i.test(lower)
  )
    return "action";
  if (
    /(?:^|\/)models?\/|entities|entity/i.test(lower) ||
    /models?\.(?:php|ts|js|py|go)$/i.test(lower)
  )
    return "model";
  if (
    lower.includes("service") ||
    /(?:^|\/)(?:adapters?|gateways?|providers?)\//i.test(lower)
  )
    return "service";
  if (lower.includes("repository") || lower.includes("repo"))
    return "repository";
  if (/(?:^|\/)actions?\/|action\.(?:php|ts|js|py|go)$/i.test(lower))
    return "action";
  if (lower.includes("job") || lower.includes("queue")) return "job";
  if (lower.includes("event")) return "event";
  if (lower.includes("listener")) return "listener";
  if (lower.includes("middleware")) return "middleware";
  if (
    lower.includes("request") ||
    lower.includes("serializer") ||
    lower.includes("schema")
  )
    return "request";
  if (lower.includes("resource")) return "resource";
  if (
    lower.includes(".blade.php") ||
    lower.includes("views/") ||
    lower.includes("templates/")
  )
    return "view";
  if (lower.includes("route") || lower.includes("router")) return "route";
  if (lower.includes("util") || lower.includes("helper")) return "util";
  // Non-MVC structural archetypes (libraries, CLIs, compilers, MCP servers, engines)
  if (/(?:^|\/)slice\/.*(?:routing|route)/i.test(lower)) return "route";
  if (
    /(?:^|\/)slice\//i.test(lower) ||
    /-(?:semantic|routing)\.(?:ts|js)$/i.test(lower)
  )
    return "parser";
  if (
    /(?:^|\/)(?:parsers?|extractors?)\//i.test(lower) ||
    /(?:parser|extractor|lexer|tokenizer)\.(?:ts|js|py|go|php|rs|rb|java|cs)$/i.test(
      lower,
    )
  )
    return "parser";
  if (
    /(?:^|\/)resolvers?\//i.test(lower) ||
    /(?:resolver|tracer|locator)\.(?:ts|js|py|go|php|rs|rb|java|cs)$/i.test(
      lower,
    )
  )
    return "resolver";
  if (
    /(?:^|\/)(?:pipelines?|ingestion|workflows?)\//i.test(lower) ||
    /(?:pipeline|ingestor|indexer)\.(?:ts|js|py|go|php|rs|rb|java|cs)$/i.test(
      lower,
    )
  )
    return "pipeline";
  if (
    /(?:^|\/)config\//i.test(lower) ||
    /(?:config|settings|loader)\.(?:ts|js|py|go|php|rs|rb|java|cs)$/i.test(
      lower,
    )
  )
    return "config";
  if (
    /(?:server|watcher|daemon|manager|runtime|client)\.(?:ts|js|py|go|php|rs|rb|java|cs)$/i.test(
      lower,
    )
  )
    return "server";
  if (
    /(?:^|\/)(?:boundary|retrieval|discovery|telemetry)\//i.test(lower) ||
    /(?:evaluator|auditor|detector|orchestrator)\.(?:ts|js|py|go|php|rs|rb|java|cs)$/i.test(
      lower,
    )
  )
    return "service";

  return "unknown";
}

export function matchesSimpleGlob(
  path: string,
  pattern: string,
  allowBasename: boolean = true,
): boolean {
  const normalizedPath = path.replace(/\\/g, "/").replace(/^\.\//, "");
  const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "");

  const escaped = normalizedPattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr = escaped
    .replace(/\*\*\//g, "\0GLOB_GLOB_SLASH\0")
    .replace(/\*\*/g, "\0GLOB_GLOB\0")
    .replace(/\*/g, "\0GLOB_STAR\0")
    .replace(/\?/g, "\0GLOB_Q\0")
    .replace(/\0GLOB_GLOB_SLASH\0/g, "(?:.*\\/)?")
    .replace(/\0GLOB_GLOB\0/g, ".*")
    .replace(/\0GLOB_STAR\0/g, "[^/]*")
    .replace(/\0GLOB_Q\0/g, "[^/]");

  const regex = new RegExp(`^${regexStr}$`, "i");
  if (regex.test(normalizedPath)) {
    return true;
  }

  // If pattern does not contain directory separators, allow matching against the basename
  if (allowBasename && !normalizedPattern.includes("/")) {
    const base = normalizedPath.split("/").pop() ?? "";
    return regex.test(base);
  }

  return false;
}
