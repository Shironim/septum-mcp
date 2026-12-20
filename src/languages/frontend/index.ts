import type { LanguageAdapter } from "../types.ts";

export const frontendLanguageAdapter: LanguageAdapter = {
  id: "frontend",
  extensions: [".vue", ".astro", ".svelte"],
  capabilities: {
    deepContext: "unsupported",
    importResolution: "partial",
    contractEncapsulation: "import_only",
  },
  matchesFile(filePath: string): boolean {
    return /\.(?:vue|astro|svelte)$/i.test(filePath);
  },
};
