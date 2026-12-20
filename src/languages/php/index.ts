import { DIP_EXTRACTORS } from "../../core/architecture/dip-extractors-oop.ts";
import type { LanguageAdapter } from "../types.ts";

export const phpLanguageAdapter: LanguageAdapter = {
  id: "php",
  extensions: [".php"],
  capabilities: {
    deepContext: "bounded_references",
    importResolution: "partial",
    contractEncapsulation: "partial",
  },
  extractDipBindings: DIP_EXTRACTORS.php,
  callKeywords: [
    "function",
    "class",
    "array",
    "echo",
    "print",
    "isset",
    "empty",
    "unset",
    "list",
    "match",
    "foreach",
    "elseif",
    "throw",
    "new",
    "clone",
    "die",
    "exit",
    "eval",
    "include",
    "include_once",
    "require",
    "require_once",
    "count",
    "sprintf",
    "in_array",
    "array_map",
    "array_filter",
    "array_merge",
  ],
  matchesFile(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return lower.endsWith(".php") && !lower.endsWith(".blade.php");
  },
  isTestFile(filePath: string): boolean {
    return /Test\.php$/i.test(filePath);
  },
};
