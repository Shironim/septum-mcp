import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTypeOnlyImport } from "../../src/core/resolver/graph-analysis.ts";
import { ImportResolver } from "../../src/core/resolver/import-resolver.ts";

describe("isTypeOnlyImport", () => {
  test("recognizes top-level and inline type-only imports/exports without skipping runtime values", () => {
    expect(isTypeOnlyImport("import type { Foo } from './a';")).toBe(true);
    expect(isTypeOnlyImport("export type { Foo } from './a';")).toBe(true);
    expect(
      isTypeOnlyImport(
        "import { type AllCollections } from '../../../index.js';",
      ),
    ).toBe(true);
    expect(
      isTypeOnlyImport("import { type A, type B as C } from './types';"),
    ).toBe(true);
    expect(isTypeOnlyImport("export { type Foo } from './bar';")).toBe(true);

    // Mixed or runtime imports must remain false
    expect(isTypeOnlyImport("import { type A, realValue } from './a';")).toBe(
      false,
    );
    expect(isTypeOnlyImport("import Default, { type A } from './a';")).toBe(
      false,
    );
    expect(
      isTypeOnlyImport("import { createError, ErrorCode } from '../index.js';"),
    ).toBe(false);
  });
});

describe("pnpm-workspace.yaml resolution", () => {
  test("resolves workspace package imports declared in pnpm-workspace.yaml", () => {
    const root = mkdtempSync(join(tmpdir(), "septum-pnpm-ws-"));
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "root", private: true }),
      );
      writeFileSync(
        join(root, "pnpm-workspace.yaml"),
        "packages:\n  - api\n  - packages/*\n",
      );
      mkdirSync(join(root, "api", "src"), { recursive: true });
      writeFileSync(
        join(root, "api", "package.json"),
        JSON.stringify({ name: "@acme/api" }),
      );
      writeFileSync(
        join(root, "api", "src", "service.ts"),
        "import { format } from '@acme/utils';\n",
      );
      mkdirSync(join(root, "packages", "utils", "src"), { recursive: true });
      writeFileSync(
        join(root, "packages", "utils", "package.json"),
        JSON.stringify({ name: "@acme/utils", main: "src/index.ts" }),
      );
      writeFileSync(
        join(root, "packages", "utils", "src", "index.ts"),
        "export const format = (s: string) => s;\n",
      );

      const resolver = new ImportResolver(root);
      const res = resolver.resolve("@acme/utils", "api/src/service.ts");
      expect(res.status).toBe("resolved");
      expect(res.targets[0]?.files).toContain("packages/utils/src/index.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("falls back to src/index.ts when workspace package exports point to unbuilt dist/", () => {
    const root = mkdtempSync(join(tmpdir(), "septum-pnpm-unbuilt-"));
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ name: "root", private: true }),
      );
      writeFileSync(
        join(root, "pnpm-workspace.yaml"),
        "packages:\n  - api\n  - packages/*\n",
      );
      mkdirSync(join(root, "api", "src"), { recursive: true });
      writeFileSync(
        join(root, "api", "package.json"),
        JSON.stringify({ name: "@acme/api" }),
      );
      writeFileSync(
        join(root, "api", "src", "service.ts"),
        "import { Err } from '@acme/errors';\n",
      );
      mkdirSync(join(root, "packages", "errors", "src"), { recursive: true });
      writeFileSync(
        join(root, "packages", "errors", "package.json"),
        JSON.stringify({
          name: "@acme/errors",
          exports: { ".": "./dist/index.js" },
          main: "dist/index.js",
        }),
      );
      writeFileSync(
        join(root, "packages", "errors", "src", "index.ts"),
        "export const Err = 1;\n",
      );

      const resolver = new ImportResolver(root);
      const res = resolver.resolve("@acme/errors", "api/src/service.ts");
      expect(res.status).toBe("resolved");
      expect(res.targets[0]?.files).toContain("packages/errors/src/index.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
