import { DIP_EXTRACTORS } from "../../core/architecture/dip-extractors-oop.ts";
import type { LanguageAdapter } from "../types.ts";

export { resolveRust } from "../../core/resolver/languages/rust.ts";
export { RustExtractor } from "../../core/parser/extractors/rust.ts";

export const rustLanguageAdapter: LanguageAdapter = {
  id: "rust",
  extensions: [".rs"],
  capabilities: {
    deepContext: "bounded_references",
    importResolution: "partial",
    contractEncapsulation: "partial",
  },
  extractDipBindings: DIP_EXTRACTORS.rust,
  callKeywords: [
    "fn",
    "let",
    "mut",
    "match",
    "loop",
    "while",
    "unsafe",
    "async",
    "await",
    "move",
    "ref",
    "struct",
    "enum",
    "trait",
    "impl",
    "where",
    "crate",
    "super",
    "self",
    "Some",
    "None",
    "Ok",
    "Err",
    "Box",
    "Arc",
    "Rc",
    "Vec",
    "String",
    "println",
    "eprintln",
    "format",
    "panic",
    "assert",
    "assert_eq",
    "todo",
    "unimplemented",
    "unreachable",
    "vec",
    "dbg",
  ],
  isInterfaceSymbol(kind: string): boolean {
    return kind === "trait" || kind === "interface";
  },
  matchesFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith(".rs");
  },
  isTestFile(filePath: string): boolean {
    return /(?:^|\/)(?:tests?\/.*|.*_tests?)\.rs$/i.test(filePath);
  },
};
