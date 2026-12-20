import * as path from "node:path";
import { getLanguageAdapter } from "./language-ports.ts";

export type LanguageDefinition = {
  id: string;
  extensions: string[];
  aliases: string[];
  extractor: string | null;
  method:
    "tree-sitter" | "template-scanner" | "embedded-script" | "unsupported";
  grammar?: string;
  grammarOverrides?: Record<string, string>;
  limits: string;
};

export const LANGUAGE_CAPABILITIES: readonly LanguageDefinition[] = [
  {
    id: "blade",
    extensions: [".blade.php"],
    aliases: [],
    extractor: "blade",
    method: "template-scanner",
    limits:
      "Literal directives/components only; no PHP or template syntax validation.",
  },
  {
    id: "typescript",
    extensions: [".ts", ".tsx", ".mts", ".cts"],
    aliases: ["ts", "tsx"],
    extractor: "typescript",
    method: "tree-sitter",
    grammar: "typescript",
    grammarOverrides: { ".tsx": "tsx", tsx: "tsx" },
    limits:
      "Selected declarations/imports; no type checking or complete module resolution.",
  },
  {
    id: "javascript",
    extensions: [".js", ".jsx", ".mjs", ".cjs"],
    aliases: ["js", "jsx"],
    extractor: "typescript",
    method: "tree-sitter",
    grammar: "javascript",
    limits:
      "Selected declarations/imports; dynamic targets and module conditions are incomplete.",
  },
  {
    id: "php",
    extensions: [".php"],
    aliases: [],
    extractor: "php",
    method: "tree-sitter",
    grammar: "php",
    limits:
      "Selected declarations/imports; partial PSR-4/domain resolution, no runtime reflection.",
  },
  {
    id: "python",
    extensions: [".py"],
    aliases: ["py"],
    extractor: "python",
    method: "tree-sitter",
    grammar: "python",
    limits:
      "Selected declarations/imports; package resolution and dynamic attributes incomplete.",
  },
  {
    id: "go",
    extensions: [".go"],
    aliases: ["golang"],
    extractor: "go",
    method: "tree-sitter",
    grammar: "go",
    limits:
      "Selected declarations/imports; no complete module/package or receiver resolution.",
  },
  {
    id: "rust",
    extensions: [".rs"],
    aliases: ["rs"],
    extractor: "rust",
    method: "tree-sitter",
    grammar: "rust",
    limits:
      "Literal Cargo/module/path dependency resolution; cfg remains conditional, no macro expansion or trait dispatch proof.",
  },
  {
    id: "java",
    extensions: [".java"],
    aliases: [],
    extractor: "java",
    method: "tree-sitter",
    grammar: "java",
    limits:
      "Local source types/packages and literal Maven/Gradle project roots; no complete binary classpath or build execution.",
  },
  {
    id: "csharp",
    extensions: [".cs"],
    aliases: ["cs", "c_sharp"],
    extractor: "csharp",
    method: "tree-sitter",
    grammar: "c_sharp",
    limits:
      "Local namespaces/types and literal project references; conditional MSBuild inputs remain uncertain, no assembly namespace inference from package names.",
  },
  {
    id: "ruby",
    extensions: [".rb"],
    aliases: ["rb"],
    extractor: "ruby",
    method: "tree-sitter",
    grammar: "ruby",
    limits:
      "Literal require_relative, conventional lib roots and declared gems; no dynamic load-path, Zeitwerk configuration or metaprogramming execution.",
  },
  {
    id: "frontend",
    extensions: [".vue", ".astro", ".svelte"],
    aliases: [],
    extractor: "frontend",
    method: "embedded-script",
    limits:
      "Scans script/frontmatter as TypeScript; no whole-template AST validation.",
  },
  {
    id: "kotlin",
    extensions: [".kt"],
    aliases: [],
    extractor: null,
    method: "unsupported",
    limits:
      "Recognized for unsupported-file diagnostics; no registered grammar or extractor.",
  },
  {
    id: "scala",
    extensions: [".scala"],
    aliases: [],
    extractor: null,
    method: "unsupported",
    limits: "Recognized only; no registered grammar or extractor.",
  },
  {
    id: "zig",
    extensions: [".zig"],
    aliases: [],
    extractor: null,
    method: "unsupported",
    limits: "Recognized only; no registered grammar or extractor.",
  },
];

export function getLanguageCapability(
  filePath: string,
): LanguageDefinition | undefined {
  const lower = filePath.toLowerCase();
  return LANGUAGE_CAPABILITIES.find((language) =>
    language.extensions.some((ext) => lower.endsWith(ext)),
  );
}

export function getOperationCapabilities(filePath: string) {
  const language = getLanguageCapability(filePath);
  const adapter = getLanguageAdapter(filePath);
  const declarations = language?.extractor ? "partial" : "unsupported";
  const importResolution =
    adapter?.capabilities?.importResolution ?? "unsupported";
  return {
    language: language?.id ?? "unknown",
    declarations,
    import_resolution: importResolution,
    source_context: declarations,
    deep_context: adapter?.capabilities?.deepContext ?? "unsupported",
    caller_analysis: language?.extractor ? "lexical_heuristic" : "unsupported",
    runtime_dispatch: "unverified",
    architecture_audit: {
      boundary_and_layers: importResolution,
      dip_analysis: adapter?.extractDipBindings
        ? "ast_bindings"
        : "unsupported",
      contract_encapsulation:
        adapter?.capabilities?.contractEncapsulation ??
        (importResolution === "partial" ? "import_only" : "unsupported"),
    },
    limits: language?.limits ?? "No registered language extractor.",
  };
}

export function grammarFileForKey(keyOrPath: string): string | null {
  const key = keyOrPath.trim().toLowerCase();
  if (key.endsWith(".wasm")) return key;
  const language =
    LANGUAGE_CAPABILITIES.find(
      (l) => l.id === key || l.aliases.includes(key),
    ) ?? getLanguageCapability(key);
  if (!language?.grammar) return null;
  const grammar =
    language.grammarOverrides?.[key] ??
    language.grammarOverrides?.[path.extname(key)] ??
    language.grammar;
  return `tree-sitter-${grammar}.wasm`;
}
