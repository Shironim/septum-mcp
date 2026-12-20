import {
  getLanguageAdapter as lookupLanguageAdapter,
  registerLanguageAdapters,
  type LanguageAdapter,
} from "../core/parser/language-ports.ts";
import { bladeLanguageAdapter } from "./blade/index.ts";
import { csharpLanguageAdapter } from "./csharp/index.ts";
import { frontendLanguageAdapter } from "./frontend/index.ts";
import { goLanguageAdapter } from "./go/index.ts";
import { javaLanguageAdapter } from "./java/index.ts";
import { javascriptLanguageAdapter } from "./javascript/index.ts";
import { phpLanguageAdapter } from "./php/index.ts";
import { pythonLanguageAdapter } from "./python/index.ts";
import { rubyLanguageAdapter } from "./ruby/index.ts";
import { rustLanguageAdapter } from "./rust/index.ts";
import { typescriptLanguageAdapter } from "./typescript/index.ts";

// Order matters: more specific multi-suffix extensions (blade.php) precede generic (.php).
export const LANGUAGE_ADAPTERS: readonly LanguageAdapter[] = [
  bladeLanguageAdapter,
  typescriptLanguageAdapter,
  javascriptLanguageAdapter,
  phpLanguageAdapter,
  pythonLanguageAdapter,
  goLanguageAdapter,
  rustLanguageAdapter,
  javaLanguageAdapter,
  csharpLanguageAdapter,
  rubyLanguageAdapter,
  frontendLanguageAdapter,
];

let initialized = false;

/** Idempotently registers all built-in language adapters into core's port registry. */
export function ensureLanguageAdaptersRegistered(): void {
  if (!initialized) {
    registerLanguageAdapters(LANGUAGE_ADAPTERS);
    initialized = true;
  }
}

ensureLanguageAdaptersRegistered();

/** Returns the registered LanguageAdapter owning the given file path, if any. */
export function getLanguageAdapter(
  filePath: string,
): LanguageAdapter | undefined {
  ensureLanguageAdaptersRegistered();
  return lookupLanguageAdapter(filePath);
}
