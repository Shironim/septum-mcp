import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { auditStagedFiles } from "../../src/core/boundary/staged-auditor.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { handleCheckCommand } from "../../src/cli/commands/check.ts";

function initGitRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Test User"], {
    cwd: dir,
    stdio: "ignore",
  });
}

describe("Nuxt & staged resolution fixes", () => {
  test("auditStagedFiles overlays gitignored .nuxt/tsconfig*.json for ~/ and @/ resolution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-nuxt-staged-"));
    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);
    try {
      initGitRepo(dir);
      writeFileSync(join(dir, ".gitignore"), ".nuxt/\n");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "nuxt-app", dependencies: { nuxt: "^3.16.0" } }),
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          references: [{ path: "./.nuxt/tsconfig.app.json" }],
        }),
      );
      mkdirSync(join(dir, ".nuxt"), { recursive: true });
      writeFileSync(
        join(dir, ".nuxt/tsconfig.app.json"),
        JSON.stringify({
          compilerOptions: {
            paths: {
              "~/*": ["../custom-app/*"],
              "@/*": ["../custom-app/*"],
            },
          },
        }),
      );
      // Symlinked tsconfig inside .nuxt should be ignored safely.
      writeFileSync(
        join(dir, "outside.json"),
        JSON.stringify({ compilerOptions: {} }),
      );
      symlinkSync(
        join(dir, "outside.json"),
        join(dir, ".nuxt/tsconfig.symlink.json"),
      );

      mkdirSync(join(dir, "custom-app/utils"), { recursive: true });
      writeFileSync(
        join(dir, "custom-app/utils/format.ts"),
        "export const fmt = (v: string) => v.trim();\n",
      );
      mkdirSync(join(dir, "custom-app/pages"), { recursive: true });
      writeFileSync(
        join(dir, "custom-app/pages/index.ts"),
        'import { fmt } from "~/utils/format";\nimport { fmt as fmt2 } from "@/utils/format";\nexport const out = fmt(fmt2("ok"));\n',
      );

      execFileSync(
        "git",
        [
          "add",
          ".gitignore",
          "package.json",
          "tsconfig.json",
          "custom-app/utils/format.ts",
          "custom-app/pages/index.ts",
        ],
        {
          cwd: dir,
          stdio: "ignore",
        },
      );

      const config = SeptumConfigSchema.parse({
        domains: {
          app: { root: "custom-app", allowed_dependencies: ["app"] },
        },
        settings: { enforcement: "strict" },
      });

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(dir, repo),
      );
      const result = await auditStagedFiles(evaluator, config, dir, repo);

      expect(result.violations).toHaveLength(0);
      expect(result.resolution_issues).toHaveLength(0);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isNuxtProject recognizes nuxt.config.mts/.mjs and nuxt_alias_fallback probes src/ and custom srcDir", () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-nuxt-fallback-"));
    try {
      // Case 1: nuxt.config.mts with default src/ directory
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "nuxt-mts" }),
      );
      writeFileSync(
        join(dir, "nuxt.config.mts"),
        "export default defineNuxtConfig({});\n",
      );
      mkdirSync(join(dir, "src/utils"), { recursive: true });
      writeFileSync(join(dir, "src/utils/helper.ts"), "export const h = 1;\n");
      writeFileSync(
        join(dir, "src/index.ts"),
        'import { h } from "~/utils/helper";\nexport { h };\n',
      );

      const resolver = new ModuleResolver(dir);
      const resTilde = resolver.resolveImport("~/utils/helper", "src/index.ts");
      expect(resTilde.status).toBe("resolved");
      expect(resTilde.reason).toBe("nuxt_alias_fallback");
      expect(resTilde.targets[0]?.files).toEqual(["src/utils/helper.ts"]);

      // Case 2: custom srcDir declared in nuxt.config.mjs
      const dirCustom = mkdtempSync(join(tmpdir(), "septum-nuxt-srcdir-"));
      try {
        writeFileSync(
          join(dirCustom, "package.json"),
          JSON.stringify({ name: "nuxt-mjs" }),
        );
        writeFileSync(
          join(dirCustom, "nuxt.config.mjs"),
          "export default defineNuxtConfig({\n  srcDir: 'client',\n});\n",
        );
        mkdirSync(join(dirCustom, "client/lib"), { recursive: true });
        writeFileSync(
          join(dirCustom, "client/lib/api.ts"),
          "export const api = 1;\n",
        );
        writeFileSync(
          join(dirCustom, "client/main.ts"),
          'import { api } from "@/lib/api";\nexport { api };\n',
        );

        const resolverCustom = new ModuleResolver(dirCustom);
        const resAt = resolverCustom.resolveImport(
          "@/lib/api",
          "client/main.ts",
        );
        expect(resAt.status).toBe("resolved");
        expect(resAt.reason).toBe("nuxt_alias_fallback");
        expect(resAt.targets[0]?.files).toEqual(["client/lib/api.ts"]);
      } finally {
        rmSync(dirCustom, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auditStagedFiles tags unstaged working-tree targets as unstaged_target and check --staged --strict fails closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-unstaged-target-"));
    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);
    try {
      initGitRepo(dir);
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "split-commit" }),
      );
      writeFileSync(
        join(dir, "septum.toml"),
        `[settings]\nenforcement = "strict"\n\n[domains.app]\nroot = "src"\nallowed_dependencies = ["app"]\n`,
      );
      mkdirSync(join(dir, "src"), { recursive: true });
      // Target file exists in working tree, but is NOT staged.
      writeFileSync(join(dir, "src/new-helper.ts"), "export const x = 42;\n");
      // Staged file imports both the unstaged target and a genuinely undeclared package.
      writeFileSync(
        join(dir, "src/consumer.ts"),
        'import { x } from "./new-helper";\nimport missingPkg from "not-a-declared-pkg";\nexport const y = [x, missingPkg];\n',
      );

      execFileSync(
        "git",
        ["add", "package.json", "septum.toml", "src/consumer.ts"],
        { cwd: dir, stdio: "ignore" },
      );

      const config = SeptumConfigSchema.parse({
        domains: {
          app: { root: "src", allowed_dependencies: ["app"] },
        },
        settings: { enforcement: "strict" },
      });

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(dir, repo),
      );
      const result = await auditStagedFiles(evaluator, config, dir, repo);

      expect(result.violations).toHaveLength(0);
      expect(result.resolution_issues).toHaveLength(2);
      const byTarget = new Map(
        result.resolution_issues.map((i) => [i.source.target, i]),
      );
      expect(byTarget.get("./new-helper")?.status).toBe("unresolved");
      expect(byTarget.get("./new-helper")?.reason).toBe("unstaged_target");
      expect(byTarget.get("not-a-declared-pkg")?.status).toBe("unresolved");
      expect(byTarget.get("not-a-declared-pkg")?.reason).toBe(
        "package_not_declared",
      );

      // Verify CLI check --staged --strict surfaces unstaged_target and exits 1 (fail-closed).
      mkdirSync(join(dir, ".septum"), { recursive: true });
      const diskDb = new SeptumDatabase(join(dir, ".septum/septum.db"));
      const diskRepo = new SeptumRepository(diskDb.raw);
      diskRepo.upsertDomain("app", config.domains.app!, dir);
      diskDb.close();

      const prevCwd = process.cwd();
      const prevExitCode = process.exitCode;
      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) =>
        warnings.push(args.map(String).join(" "));
      try {
        process.chdir(dir);
        process.exitCode = 0;
        await handleCheckCommand({ staged: true, strict: true, json: true });
        expect(process.exitCode).toBe(1);
        const payload = JSON.parse(warnings.join("\n"));
        expect(payload.status).toBe("unknown");
        expect(payload.message).toContain("unstaged working-tree target(s)");
        expect(
          payload.resolution_issues.some(
            (i: { reason: string }) => i.reason === "unstaged_target",
          ),
        ).toBe(true);
      } finally {
        console.warn = origWarn;
        process.chdir(prevCwd);
        process.exitCode = prevExitCode ?? 0;
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
