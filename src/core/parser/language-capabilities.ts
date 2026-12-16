import grammarPackage from "tree-sitter-wasms/package.json";
import { ANALYSIS_FINGERPRINT } from "./implementation-fingerprint.ts";
import {
  LANGUAGE_CAPABILITIES,
  getLanguageCapability,
  getOperationCapabilities,
  grammarFileForKey,
} from "./language-registry.ts";

export {
  LANGUAGE_CAPABILITIES,
  getLanguageCapability,
  getOperationCapabilities,
  grammarFileForKey,
};
export const PARSER_FINGERPRINT = ANALYSIS_FINGERPRINT;

export function getParserCapabilities(full: boolean) {
  const common = {
    parser_revision: PARSER_FINGERPRINT,
    grammar_package: `${grammarPackage.name}@${grammarPackage.version}`,
    coverage: "partial",
    status_contract:
      "parsed = parser/scanner completed; degraded = recovery/fallback; unsupported = no extractor. None implies complete extraction or runtime correctness.",
  };
  return full
    ? {
        ...common,
        languages: LANGUAGE_CAPABILITIES.map((l) => ({
          id: l.id,
          extensions: l.extensions,
          extractor: l.extractor,
          method: l.method,
          coverage: l.extractor ? "partial" : "none",
          grammars: [
            ...new Set(l.extensions.map(grammarFileForKey).filter(Boolean)),
          ],
          limits: l.limits,
          operations: getOperationCapabilities(`source${l.extensions[0]}`),
          evidence:
            l.method === "tree-sitter"
              ? "tests/unit/language-capabilities.test.ts; tests/unit/parser-recovery.test.ts"
              : "tests/unit/language-capabilities.test.ts",
        })),
      }
    : {
        ...common,
        languages: Object.fromEntries(
          LANGUAGE_CAPABILITIES.map((l) => [l.id, l.method]),
        ),
        detail_hint:
          "Use detail_level='full' for extensions, grammar assets and per-language limits.",
      };
}
