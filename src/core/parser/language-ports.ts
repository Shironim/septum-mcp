import type { AuditFileCache } from "../architecture/audit-cache.ts";
import type { RawBinding } from "../architecture/dip-types.ts";

export interface LanguageAdapterCapabilities {
  readonly deepContext: "bounded_references" | "unsupported";
  readonly importResolution?: "partial" | "unsupported";
  readonly contractEncapsulation?: "partial" | "import_only" | "unsupported";
}

export type DipBindingExtractor = (
  filePath: string,
  content: string,
  cache?: AuditFileCache,
) => Promise<RawBinding[]> | RawBinding[];

/**
 * Cohesive per-language adapter contract keeping language-specific rules
 * (test file conventions, contract exemptions, DIP extractors, capabilities) outside core analyzers.
 */
export interface LanguageAdapter {
  readonly id: string;
  readonly extensions: readonly string[];
  readonly capabilities?: LanguageAdapterCapabilities;
  matchesFile(filePath: string): boolean;
  /** Returns true when the given file follows the language's unit/integration test convention. */
  isTestFile?(filePath: string): boolean;
  /** Returns true when a public symbol is an idiomatic standard-library interface exempted from transport_leak. */
  isExemptTransportLeak?(symbolName: string, filePath: string): boolean;
  /** Returns true when a language symbol represents an abstraction/interface beyond raw AST kind (e.g. Python Protocol/ABC). */
  isInterfaceSymbol?(kind: string, signature?: string | null): boolean;
  /** Optional AST extractor for Dependency Inversion Principle (DIP) compliance analysis. */
  readonly extractDipBindings?: DipBindingExtractor;
  /** Optional language-specific keywords excluded from lexical outbound-call scanning in deep context BFS. */
  readonly callKeywords?: readonly string[];
}

let registeredAdapters: readonly LanguageAdapter[] = [];

/**
 * Registers the ordered list of language adapters (composition root wiring).
 * Order matters: more specific multi-suffix extensions (e.g. .blade.php) precede generic (.php).
 */
export function registerLanguageAdapters(
  adapters: readonly LanguageAdapter[],
): void {
  registeredAdapters = [...adapters];
}

/** Returns the currently registered language adapters in priority order. */
export function getLanguageAdapters(): readonly LanguageAdapter[] {
  return registeredAdapters;
}

/** Returns the registered LanguageAdapter owning the given file path, if any. */
export function getLanguageAdapter(
  filePath: string,
): LanguageAdapter | undefined {
  return registeredAdapters.find((adapter) => adapter.matchesFile(filePath));
}
