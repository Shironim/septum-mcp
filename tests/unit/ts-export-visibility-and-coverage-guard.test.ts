import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TypeScriptExtractor } from "../../src/core/parser/extractors/typescript";
import { extractWithTypeScriptCompiler } from "../../src/core/parser/extractors/typescript-compiler-fallback";
import { extractTypeScriptFallback } from "../../src/core/parser/extractors/typescript-fallback";
import { FrontendExtractor } from "../../src/core/parser/extractors/frontend";
import { analyzeUnusedManifestDependencies } from "../../src/core/architecture/manifest-hygiene";
import type { SeptumRepository } from "../../src/core/database/repository";

const SAMPLE_TS = `
function localHelper() { return 1; }
export function publicApi() { return localHelper(); }
class InternalClass {}
export class ExportedClass {}
interface InternalIface {}
export interface ExportedIface {}
type InternalType = string;
export type ExportedType = number;
enum InternalEnum { A }
export enum ExportedEnum { B }
`;

describe("TypeScript and Vue SFC export visibility", () => {
  test("TypeScriptExtractor respects export modifier for functions, classes, interfaces, types, and enums", async () => {
    const extractor = new TypeScriptExtractor();
    const res = await extractor.extract("sample.ts", SAMPLE_TS);
    const byName = new Map(res.symbols.map((s) => [s.name, s.visibility]));

    expect(byName.get("localHelper")).toBe("private");
    expect(byName.get("publicApi")).toBe("public");
    expect(byName.get("InternalClass")).toBe("private");
    expect(byName.get("ExportedClass")).toBe("public");
    expect(byName.get("InternalIface")).toBe("private");
    expect(byName.get("ExportedIface")).toBe("public");
    expect(byName.get("InternalType")).toBe("private");
    expect(byName.get("ExportedType")).toBe("public");
    expect(byName.get("InternalEnum")).toBe("private");
    expect(byName.get("ExportedEnum")).toBe("public");
  });

  test("TS compiler fallback and regex fallback respect export modifier", () => {
    const compilerRes = extractWithTypeScriptCompiler("sample.ts", SAMPLE_TS);
    expect(compilerRes).not.toBeNull();
    const compMap = new Map(
      compilerRes!.symbols.map((s) => [s.name, s.visibility]),
    );
    expect(compMap.get("localHelper")).toBe("private");
    expect(compMap.get("publicApi")).toBe("public");
    expect(compMap.get("InternalClass")).toBe("private");
    expect(compMap.get("ExportedClass")).toBe("public");
    expect(compMap.get("InternalType")).toBe("private");
    expect(compMap.get("ExportedType")).toBe("public");

    const regexRes = extractTypeScriptFallback(SAMPLE_TS);
    const regexMap = new Map(
      regexRes.symbols.map((s) => [s.name, s.visibility]),
    );
    expect(regexMap.get("localHelper")).toBe("private");
    expect(regexMap.get("publicApi")).toBe("public");
    expect(regexMap.get("InternalClass")).toBe("private");
    expect(regexMap.get("ExportedClass")).toBe("public");
    expect(regexMap.get("InternalType")).toBe("private");
    expect(regexMap.get("ExportedType")).toBe("public");
  });

  test("FrontendExtractor marks Vue <script setup> declarations as private", async () => {
    const vue = `<script setup lang="ts">
function handleDeleteFeedback() { return true; }
const count = 0;
</script>
<template><button @click="handleDeleteFeedback">{{ count }}</button></template>`;
    const extractor = new FrontendExtractor();
    const res = await extractor.extract("AdminAnalytics.vue", vue);
    const fn = res.symbols.find((s) => s.name === "handleDeleteFeedback");
    expect(fn).toBeDefined();
    expect(fn?.visibility).toBe("private");
  });
});

describe("analyzeUnusedManifestDependencies coverage guard", () => {
  test("returns empty when uncovered_files indicates partial workspace coverage", () => {
    const tmp = mkdtempSync(join(tmpdir(), "septum-manifest-guard-"));
    try {
      writeFileSync(
        join(tmp, "package.json"),
        JSON.stringify({ dependencies: { "@chat-adapter/discord": "^1.0.0" } }),
      );
      const fakeRepo = {
        getAllDependenciesWithDomains: () => [
          { is_external: 1, target: "vue" },
        ],
        getMeta: (key: string) =>
          key === "uncovered_files"
            ? JSON.stringify(["layers/nuxi/agent/channels/discord.ts"])
            : null,
      } as unknown as SeptumRepository;

      const unused = analyzeUnusedManifestDependencies(fakeRepo, tmp, [
        { path: "app/app.vue" },
      ]);
      expect(unused).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
