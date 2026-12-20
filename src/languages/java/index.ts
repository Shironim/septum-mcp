import { DIP_EXTRACTORS } from "../../core/architecture/dip-extractors-oop.ts";
import type { LanguageAdapter } from "../types.ts";

export { resolveJava } from "../../core/resolver/languages/managed.ts";
export { JavaExtractor } from "../../core/parser/extractors/java.ts";

export const javaLanguageAdapter: LanguageAdapter = {
  id: "java",
  extensions: [".java"],
  capabilities: {
    deepContext: "bounded_references",
    importResolution: "partial",
    contractEncapsulation: "partial",
  },
  extractDipBindings: DIP_EXTRACTORS.java,
  callKeywords: [
    "new",
    "super",
    "this",
    "synchronized",
    "catch",
    "throw",
    "throws",
    "instanceof",
    "class",
    "interface",
    "enum",
    "record",
    "assert",
  ],
  matchesFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith(".java");
  },
  isTestFile(filePath: string): boolean {
    return /Tests?\.java$/i.test(filePath);
  },
};
