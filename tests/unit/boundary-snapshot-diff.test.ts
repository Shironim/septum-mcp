import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { ConfigLoader } from "../../src/core/config/loader.ts";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { createSeptumEngine } from "../../src/index.ts";
import { BoundaryToolSchema } from "../../src/mcp/schemas.ts";
import { handleBoundaryTool } from "../../src/mcp/tools/boundary.ts";

const cleanupRoots: string[] = [];
const CLI_ENTRY = resolve(import.meta.dir, "../../bin/septum.ts");

function createTempWorkspace(): {
  root: string;
  put: (rel: string, content: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), "septum-baseline-"));
  cleanupRoots.push(root);
  const put = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  };
  return { root, put };
}

function runCliCheck(
  cwd: string,
  args: string[],
): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("bun", ["run", CLI_ENTRY, "check", ...args], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout, stderr: "" };
  } catch (err: any) {
    return {
      exitCode: err.status ?? 1,
      stdout: err.stdout?.toString() ?? "",
      stderr: err.stderr?.toString() ?? "",
    };
  }
}

afterEach(() => {
  while (cleanupRoots.length > 0) {
    const dir = cleanupRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Boundary Baseline / Snapshot Policy Diff", () => {
  it("1. Schema validation rejects invalid snapshot combinations cleanly", () => {
    expect(() =>
      BoundaryToolSchema.parse({
        scope: "file",
        file_path: "src/a.ts",
        snapshot: "diff",
      }),
    ).toThrow(/snapshot/i);

    expect(() =>
      BoundaryToolSchema.parse({ scope: "staged", snapshot: "save" }),
    ).toThrow(/save/i);

    expect(() =>
      BoundaryToolSchema.parse({
        scope: "all",
        snapshot: "diff",
        force_baseline: true,
      }),
    ).toThrow(/force_baseline/i);

    const aliased = BoundaryToolSchema.parse({
      scope: "all",
      save_baseline: true,
      force: true,
    });
    expect(aliased.snapshot).toBe("save");
    expect(aliased.force_baseline).toBe(true);
  });

  it("2. Diff without saved baseline returns status='unknown' instead of silent approval", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"no-baseline-fixture"}\n');
    put("src/core/a.ts", "export const a = 1;\n");

    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.domains = {
        core: {
          root: "src/core",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };
      await new IngestionPipeline(repo, root).run(config);

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const res = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "diff",
          format: "json",
        }),
        repo,
        root,
      );
      const payload = JSON.parse(res.content[0]!.text);
      expect(payload.status).toBe("unknown");
      expect(payload.missing_baseline).toBe(true);
    } finally {
      db.close();
    }
  });

  it("3. Supports save -> line-shift-resilient diff -> detect new violation/cycle -> resolve old violation -> clear", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"snapshot-lifecycle-fixture"}\n');
    put(
      "src/core/secret.ts",
      "export const secret = 1;\nexport const extra = 2;\n",
    );
    put("src/core/util.ts", "export const util = 1;\n");
    // Pre-existing forbidden import in app/a.ts + circular dependency between alpha <-> beta
    put(
      "src/app/a.ts",
      "import { secret } from '../core/secret.ts';\nexport const a = secret;\n",
    );
    put(
      "src/alpha/one.ts",
      "import { two } from '../beta/two.ts';\nexport const one = () => two();\n",
    );
    put(
      "src/beta/two.ts",
      "import { one } from '../alpha/one.ts';\nexport const two = () => one;\n",
    );

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.settings.enforcement = "strict";
      config.domains = {
        core: {
          root: "src/core",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        app: {
          root: "src/app",
          allowed_dependencies: [],
          forbidden_dependencies: ["core"],
          archetypes: {},
        },
        alpha: {
          root: "src/alpha",
          allowed_dependencies: ["beta"],
          forbidden_dependencies: [],
          archetypes: {},
        },
        beta: {
          root: "src/beta",
          allowed_dependencies: ["alpha"],
          forbidden_dependencies: [],
          archetypes: {},
        },
      };

      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);
      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );

      // A. Save baseline
      const saveRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "save",
          format: "json",
        }),
        repo,
        root,
      );
      const saved = JSON.parse(saveRes.content[0]!.text);
      expect(saved.status).toBe("approved");
      expect(saved.snapshot_saved).toBe(true);
      expect(saved.baseline_violations_count).toBeGreaterThanOrEqual(2); // forbidden + circular

      // B. Shift line numbers inside src/app/a.ts without changing imports -> 0 new violations
      put(
        "src/app/a.ts",
        "// header comment 1\n// header comment 2\nimport { secret } from '../core/secret.ts';\nexport const a = secret;\n",
      );
      await pipeline.run(config, { verifyContent: true });

      const cleanDiffRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "diff",
          format: "json",
        }),
        repo,
        root,
      );
      const cleanDiff = JSON.parse(cleanDiffRes.content[0]!.text);
      expect(cleanDiff.status).toBe("approved");
      expect(cleanDiff.new_violations_count).toBe(0);
      expect(cleanDiff.baseline_violations_count).toBe(
        saved.baseline_violations_count,
      );
      expect(cleanDiff.resolved_violations_count).toBe(0);

      // C. Introduce a brand-new forbidden import in src/app/b.ts -> rejected with 1 new violation
      put(
        "src/app/b.ts",
        "import { extra } from '../core/secret.ts';\nexport const b = extra;\n",
      );
      await pipeline.run(config, { verifyContent: true });

      const regressRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "diff",
          format: "json",
        }),
        repo,
        root,
      );
      const regress = JSON.parse(regressRes.content[0]!.text);
      expect(regress.status).toBe("rejected");
      expect(regress.new_violations_count).toBe(1);
      expect(regress.violations).toHaveLength(1);
      expect(regress.violations[0].file).toBe("src/app/b.ts");
      expect(regress.baseline_violations_count).toBe(
        saved.baseline_violations_count,
      );

      // D. Remove both new and old forbidden imports in app -> resolved_violations reflects the fixed old one
      put("src/app/b.ts", "export const b = 2;\n");
      put("src/app/a.ts", "export const a = 1;\n");
      await pipeline.run(config, { verifyContent: true });

      const resolvedRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "diff",
          format: "json",
        }),
        repo,
        root,
      );
      const resolved = JSON.parse(resolvedRes.content[0]!.text);
      expect(resolved.status).toBe("approved");
      expect(resolved.new_violations_count).toBe(0);
      expect(resolved.resolved_violations_count).toBe(1);
      expect(resolved.resolved_violations[0].file).toBe("src/app/a.ts");

      // E. Clear snapshot
      const clearRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "clear",
          format: "json",
        }),
        repo,
        root,
      );
      const cleared = JSON.parse(clearRes.content[0]!.text);
      expect(cleared.status).toBe("approved");
      expect(cleared.snapshot_cleared).toBe(true);
    } finally {
      db.close();
    }
  });

  it("4. Rejects save on incomplete/unresolved imports by default, but allows force_baseline=true and subsequent partial diff", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"partial-baseline-fixture"}\n');
    put("src/core/secret.ts", "export const secret = 1;\n");
    put(
      "src/app/entry.ts",
      [
        "import { secret } from '../core/secret.ts';",
        "import { missingThing } from './does-not-exist.ts';",
        "export const out = secret + missingThing;",
      ].join("\n") + "\n",
    );

    const db = new SeptumDatabase(":memory:");
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.settings.enforcement = "strict";
      config.domains = {
        core: {
          root: "src/core",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        app: {
          root: "src/app",
          allowed_dependencies: [],
          forbidden_dependencies: ["core"],
          archetypes: {},
        },
      };
      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config);
      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );

      // Default save refuses incomplete evidence
      const rejectedSaveRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "save",
          format: "json",
        }),
        repo,
        root,
      );
      const rejectedSave = JSON.parse(rejectedSaveRes.content[0]!.text);
      expect(["unknown", "rejected"]).toContain(rejectedSave.status);
      expect(rejectedSave.snapshot_saved).toBe(false);
      expect(
        rejectedSave.next.some((h: string) => h.includes("force_baseline")),
      ).toBe(true);

      // Forced save persists known violations with is_partial=true
      const forcedSaveRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "save",
          force_baseline: true,
          format: "json",
        }),
        repo,
        root,
      );
      const forcedSave = JSON.parse(forcedSaveRes.content[0]!.text);
      expect(forcedSave.status).toBe("approved");
      expect(forcedSave.snapshot_saved).toBe(true);
      expect(forcedSave.is_partial).toBe(true);
      expect(forcedSave.baseline_violations_count).toBe(1);

      // Subsequent diff against partial baseline succeeds when no new violation exists
      const partialDiffCleanRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "diff",
          format: "json",
        }),
        repo,
        root,
      );
      const partialDiffClean = JSON.parse(partialDiffCleanRes.content[0]!.text);
      expect(partialDiffClean.status).toBe("approved");
      expect(partialDiffClean.is_partial).toBe(true);
      expect(partialDiffClean.new_violations_count).toBe(0);
      expect(partialDiffClean.baseline_violations_count).toBe(1);

      // Adding a new violation still rejects even under partial baseline
      put(
        "src/app/second.ts",
        "import { secret } from '../core/secret.ts';\nexport const s2 = secret;\n",
      );
      await pipeline.run(config, { verifyContent: true });

      const partialDiffFailRes = await handleBoundaryTool(
        evaluator,
        config,
        BoundaryToolSchema.parse({
          scope: "all",
          snapshot: "diff",
          format: "json",
        }),
        repo,
        root,
      );
      const partialDiffFail = JSON.parse(partialDiffFailRes.content[0]!.text);
      expect(partialDiffFail.status).toBe("rejected");
      expect(partialDiffFail.new_violations_count).toBe(1);
      expect(partialDiffFail.violations[0].file).toBe("src/app/second.ts");
    } finally {
      db.close();
    }
  });

  it("5. CLI septum check --save-baseline --force and --baseline honor Option A (--strict vs warn) & createSeptumEngine", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"cli-baseline-fixture"}\n');
    put("src/core/secret.ts", "export const secret = 1;\n");
    put(
      "src/app/a.ts",
      "import { secret } from '../core/secret.ts';\nexport const a = secret;\n",
    );

    const engine = createSeptumEngine({ workspacePath: root });
    try {
      await engine.registerDomain({
        domain: "core",
        domain_root: "src/core",
        allowed_dependencies: [],
        forbidden_dependencies: [],
        ingest_now: false,
      });
      await engine.registerDomain({
        domain: "app",
        domain_root: "src/app",
        allowed_dependencies: [],
        forbidden_dependencies: ["core"],
        ingest_now: true,
      });

      const engineSave = await engine.checkBoundary({
        scope: "all",
        snapshot: "save",
      });
      expect(engineSave.snapshot_saved).toBe(true);
      expect(engineSave.baseline_violations_count).toBe(1);
    } finally {
      await engine.close();
    }

    // CLI --baseline --strict --json exits 0 when only baseline violation exists
    const cleanCli = runCliCheck(root, ["--baseline", "--strict", "--json"]);
    expect(cleanCli.exitCode).toBe(0);
    const cleanJson = JSON.parse(cleanCli.stdout);
    expect(cleanJson.status).toBe("clean");
    expect(cleanJson.new_violations_count).toBe(0);
    expect(cleanJson.baseline_violations_count).toBe(1);

    // Add a new forbidden import
    put(
      "src/app/newLeak.ts",
      "import { secret } from '../core/secret.ts';\nexport const n = secret;\n",
    );

    // Option A: warn mode (no --strict) exits 0 while reporting new violation
    const warnCli = runCliCheck(root, ["--baseline", "--json"]);
    expect(warnCli.exitCode).toBe(0);
    const warnJson = JSON.parse(warnCli.stdout);
    expect(warnJson.status).toBe("violations_found");
    expect(warnJson.new_violations_count).toBe(1);

    // Option A: --strict exits 1 on new violation
    const strictCli = runCliCheck(root, ["--baseline", "--strict", "--json"]);
    expect(strictCli.exitCode).toBe(1);
    const strictJson = JSON.parse(strictCli.stdout);
    expect(strictJson.status).toBe("violations_found");
    expect(strictJson.new_violations_count).toBe(1);
  });

  it("6. Supports scope='domain' snapshot isolation and scope='staged' snapshot diff in a git repo", async () => {
    const { root, put } = createTempWorkspace();
    put("package.json", '{"name":"staged-domain-baseline"}\n');
    put("src/core/secret.ts", "export const secret = 1;\n");
    put(
      "src/app/existing.ts",
      "import { secret } from '../core/secret.ts';\nexport const e = secret;\n",
    );
    put("src/billing/clean.ts", "export const b = 1;\n");

    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: root,
      stdio: "ignore",
    });
    execFileSync("git", ["add", "."], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: root,
      stdio: "ignore",
    });

    const db = new SeptumDatabase(join(root, ".septum/septum.db"));
    try {
      const repo = new SeptumRepository(db.raw);
      const config = ConfigLoader.getDefaultConfig();
      config.settings.enforcement = "strict";
      config.domains = {
        core: {
          root: "src/core",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: {},
        },
        app: {
          root: "src/app",
          allowed_dependencies: [],
          forbidden_dependencies: ["core"],
          archetypes: {},
        },
        billing: {
          root: "src/billing",
          allowed_dependencies: [],
          forbidden_dependencies: ["core"],
          archetypes: {},
        },
      };
      await new IngestionPipeline(repo, root).run(config);
      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );

      // Save domain-scoped baseline for 'app' and workspace-wide baseline
      const domainSave = JSON.parse(
        (
          await handleBoundaryTool(
            evaluator,
            config,
            BoundaryToolSchema.parse({
              scope: "domain",
              domain: "app",
              snapshot: "save",
              format: "json",
            }),
            repo,
            root,
          )
        ).content[0]!.text,
      );
      expect(domainSave.snapshot_key).toBe("domain:app");
      expect(domainSave.baseline_violations_count).toBe(1);

      const allSave = JSON.parse(
        (
          await handleBoundaryTool(
            evaluator,
            config,
            BoundaryToolSchema.parse({
              scope: "all",
              snapshot: "save",
              format: "json",
            }),
            repo,
            root,
          )
        ).content[0]!.text,
      );
      expect(allSave.snapshot_key).toBe("all");

      // Stage an edit to src/app/existing.ts (touching lines only, violation is still baseline)
      put(
        "src/app/existing.ts",
        "// comment\nimport { secret } from '../core/secret.ts';\nexport const e = secret;\n",
      );
      execFileSync("git", ["add", "src/app/existing.ts"], {
        cwd: root,
        stdio: "ignore",
      });

      const stagedClean = JSON.parse(
        (
          await handleBoundaryTool(
            evaluator,
            config,
            BoundaryToolSchema.parse({
              scope: "staged",
              snapshot: "diff",
              format: "json",
            }),
            repo,
            root,
          )
        ).content[0]!.text,
      );
      expect(stagedClean.status).toBe("approved");
      expect(stagedClean.new_violations_count).toBe(0);
      expect(stagedClean.baseline_violations_count).toBe(1);
      expect(stagedClean.resolved_violations).toBeUndefined();

      // Now stage a new violation in src/billing/clean.ts -> rejected in staged diff
      put(
        "src/billing/clean.ts",
        "import { secret } from '../core/secret.ts';\nexport const b = secret;\n",
      );
      execFileSync("git", ["add", "src/billing/clean.ts"], {
        cwd: root,
        stdio: "ignore",
      });

      const stagedFail = JSON.parse(
        (
          await handleBoundaryTool(
            evaluator,
            config,
            BoundaryToolSchema.parse({
              scope: "staged",
              snapshot: "diff",
              format: "json",
            }),
            repo,
            root,
          )
        ).content[0]!.text,
      );
      expect(stagedFail.status).toBe("rejected");
      expect(stagedFail.new_violations_count).toBe(1);
      expect(stagedFail.violations[0].file).toBe("src/billing/clean.ts");
    } finally {
      db.close();
    }
  });
});
