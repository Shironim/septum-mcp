import { DIP_EXTRACTORS } from "../../core/architecture/dip-extractors-oop.ts";
import type { LanguageAdapter } from "../types.ts";

/**
 * Go language adapter encapsulating Go-specific architecture rules
 * so core analyzers remain language-agnostic.
 */
export const goLanguageAdapter: LanguageAdapter = {
  id: "go",
  extensions: [".go"],
  capabilities: {
    deepContext: "bounded_references",
    importResolution: "partial",
    contractEncapsulation: "partial",
  },
  extractDipBindings: DIP_EXTRACTORS.go,
  callKeywords: [
    "select",
    "func",
    "defer",
    "go",
    "range",
    "type",
    "make",
    "new",
    "len",
    "cap",
    "append",
    "copy",
    "delete",
    "close",
    "panic",
    "recover",
    "print",
    "println",
    "error",
  ],

  matchesFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith(".go");
  },

  isTestFile(filePath: string): boolean {
    return /_test\.go$/i.test(filePath);
  },

  isExemptTransportLeak(symbolName: string): boolean {
    // Go's standard net/http.RoundTripper contract requires RoundTrip(*http.Request) (*http.Response, error).
    return symbolName === "RoundTrip" || symbolName.endsWith("::RoundTrip");
  },
};
