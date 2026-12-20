import type { LanguageAdapter } from "../types.ts";

export const bladeLanguageAdapter: LanguageAdapter = {
  id: "blade",
  extensions: [".blade.php"],
  capabilities: {
    deepContext: "unsupported",
    importResolution: "unsupported",
    contractEncapsulation: "unsupported",
  },
  matchesFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith(".blade.php");
  },
};
