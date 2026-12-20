import { extractTsBindings } from "../../core/architecture/dip-extractors-core.ts";
import type { LanguageAdapter } from "../types.ts";

export const javascriptLanguageAdapter: LanguageAdapter = {
  id: "javascript",
  extensions: [".js", ".jsx", ".mjs", ".cjs"],
  capabilities: {
    deepContext: "unsupported",
    importResolution: "partial",
    contractEncapsulation: "import_only",
  },
  extractDipBindings: extractTsBindings,
  matchesFile(filePath: string): boolean {
    return /\.(?:js|jsx|mjs|cjs)$/i.test(filePath);
  },
  isTestFile(filePath: string): boolean {
    return /\.(?:test|spec)\.(?:js|jsx|mjs|cjs)$/i.test(filePath);
  },
};
