import { DIP_EXTRACTORS } from "../../core/architecture/dip-extractors-oop.ts";
import type { LanguageAdapter } from "../types.ts";

export { resolveCSharp } from "../../core/resolver/languages/managed.ts";
export { CSharpExtractor } from "../../core/parser/extractors/csharp.ts";

export const csharpLanguageAdapter: LanguageAdapter = {
  id: "csharp",
  extensions: [".cs"],
  capabilities: {
    deepContext: "bounded_references",
    importResolution: "partial",
    contractEncapsulation: "partial",
  },
  extractDipBindings: DIP_EXTRACTORS.csharp,
  callKeywords: [
    "new",
    "typeof",
    "sizeof",
    "nameof",
    "default",
    "await",
    "async",
    "lock",
    "using",
    "foreach",
    "catch",
    "throw",
    "base",
    "this",
    "checked",
    "unchecked",
    "fixed",
    "stackalloc",
    "delegate",
  ],
  matchesFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith(".cs");
  },
  isTestFile(filePath: string): boolean {
    return /Tests?\.cs$/i.test(filePath);
  },
};
