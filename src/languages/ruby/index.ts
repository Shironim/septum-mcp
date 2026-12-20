import type { LanguageAdapter } from "../types.ts";

export { resolveRuby } from "../../core/resolver/languages/ruby.ts";
export { RubyExtractor } from "../../core/parser/extractors/ruby.ts";

export const rubyLanguageAdapter: LanguageAdapter = {
  id: "ruby",
  extensions: [".rb"],
  capabilities: {
    deepContext: "unsupported",
    importResolution: "partial",
    contractEncapsulation: "import_only",
  },
  matchesFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith(".rb");
  },
  isTestFile(filePath: string): boolean {
    return /_(?:spec|test)\.rb$/i.test(filePath);
  },
};
