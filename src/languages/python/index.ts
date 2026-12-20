import { DIP_EXTRACTORS } from "../../core/architecture/dip-extractors-oop.ts";
import type { LanguageAdapter } from "../types.ts";

export const pythonLanguageAdapter: LanguageAdapter = {
  id: "python",
  extensions: [".py"],
  capabilities: {
    deepContext: "bounded_references",
    importResolution: "partial",
    contractEncapsulation: "partial",
  },
  extractDipBindings: DIP_EXTRACTORS.python,
  callKeywords: [
    "def",
    "class",
    "lambda",
    "elif",
    "with",
    "yield",
    "await",
    "assert",
    "raise",
    "print",
    "len",
    "range",
    "list",
    "dict",
    "set",
    "tuple",
    "str",
    "int",
    "float",
    "bool",
    "super",
    "isinstance",
    "issubclass",
    "hasattr",
    "getattr",
    "setattr",
    "enumerate",
    "zip",
    "map",
    "filter",
    "sorted",
    "reversed",
    "min",
    "max",
    "sum",
    "any",
    "all",
    "open",
  ],
  isInterfaceSymbol(kind: string, signature?: string | null): boolean {
    return (
      kind === "class" &&
      Boolean(
        signature &&
        /\(\s*(?:[\w.]+\.)?(?:Protocol|ABC)\s*(?:,|\))/.test(signature),
      )
    );
  },
  matchesFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith(".py");
  },
  isTestFile(filePath: string): boolean {
    return /(?:^|\/)test_[^/]+\.py$|_test\.py$/i.test(filePath);
  },
};
