import { DIP_EXTRACTORS } from "../../core/architecture/dip-extractors-oop.ts";
import type { LanguageAdapter } from "../types.ts";

export const typescriptLanguageAdapter: LanguageAdapter = {
  id: "typescript",
  extensions: [".ts", ".tsx", ".mts", ".cts"],
  capabilities: {
    deepContext: "bounded_references",
    importResolution: "partial",
    contractEncapsulation: "partial",
  },
  extractDipBindings: DIP_EXTRACTORS.typescript,
  isInterfaceSymbol(kind: string, signature?: string | null): boolean {
    if (kind === "interface") return true;
    return kind === "type" && Boolean(signature && /=\s*\{/.test(signature));
  },
  matchesFile(filePath: string): boolean {
    return /\.(?:ts|tsx|mts|cts)$/i.test(filePath);
  },
  isTestFile(filePath: string): boolean {
    return /\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/i.test(filePath);
  },
};
