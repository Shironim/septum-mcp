import { evaluateBoundary } from "../../core/boundary/audit.ts";
import { BoundaryEvaluator } from "../../core/boundary/evaluator.ts";
import type { BoundaryViolation } from "../../types/index.ts";
import { IngestionPipeline } from "../../core/ingestion/pipeline.ts";
import { auditStagedFiles } from "../../core/boundary/staged-auditor.ts";
import { ASTParserEngine } from "../../core/parser/tree-sitter.ts";
import { isResolutionInput } from "../../core/resolver/interpretation-inputs.ts";
import { ModuleResolver } from "../../core/resolver/module-resolver.ts";
import { withWorkspaceDb } from "./workspace-context.ts";

export interface CheckCommandOptions {
  strict?: boolean;
  staged?: boolean;
  domain?: string;
  json?: boolean;
}

function printBoundaryViolations(violations: BoundaryViolation[], isStrict: boolean): void {
  const log = isStrict ? console.error : console.warn;
  const bullet = isStrict ? "✕" : "•";
  log(
    isStrict
      ? `\n[Septum Boundary Violation] Found ${violations.length} boundary violation(s) [STRICT MODE - BLOCKED]:\n`
      : `\n[Septum Boundary Advisory] Found ${violations.length} boundary advisory item(s) (enforcement: warn - non-blocking):\n`
  );
  for (const v of violations) {
    log(`  ${bullet} [${v.rule.toUpperCase()}] at ${v.file}:${v.line}`);
    log(`    Source Domain:  ${v.source_domain}`);
    log(`    Target Domain:  ${v.target_domain}`);
    log(`    Import Target:  ${v.imported_target}`);
    log(`    Message:        ${v.message}\n`);
  }
  if (isStrict) {
    console.error("[Septum Failure] Process terminated with exit code 1 due to boundary violations in strict mode.");
    process.exitCode = 1;
  } else {
    console.warn("[Septum Advisory Notice] Staged changes allowed (exit code 0). To block commits on boundary violations, configure 'enforcement: \"strict\"' in septum settings or pass '--strict'.\n");
  }
}

export async function handleCheckCommand(
  optionsOrStrict?: boolean | CheckCommandOptions
): Promise<void> {
  const options: CheckCommandOptions =
    typeof optionsOrStrict === "boolean" ? { strict: optionsOrStrict } : optionsOrStrict || {};

  if (!options.json) {
    console.log(
      options.staged
        ? "[Septum] Auditing git staged files against domain boundaries..."
        : "[Septum] Running codebase boundary integrity check..."
    );
  }

  await withWorkspaceDb({}, async ({ workspaceRoot, config, repo }) => {
    if (options.strict) config.settings.enforcement = "strict";
    const evaluator = new BoundaryEvaluator(repo, new ModuleResolver(workspaceRoot, repo));
    let violations: BoundaryViolation[] = [];

    const totalDomains = Object.keys(config.domains).length;
    if (!options.staged && totalDomains === 0) {
      const isStrict = options.strict || config.settings.enforcement === "strict";
      if (options.json) {
        console.log(JSON.stringify({
          status: "not_indexed",
          strict: isStrict,
          violations: [],
          message: "No domains registered in workspace. Run 'septum init' first to discover and register domains.",
        }, null, 2));
      } else {
        console.warn("[Septum Warning] No domains registered in workspace. Run 'septum init' first to discover and register domains.");
      }
      if (isStrict) process.exitCode = 1;
      return;
    }

    if (options.staged) {
      const staged = await auditStagedFiles(evaluator, config, workspaceRoot, repo);
      violations = staged.violations;
      const stagedSourceFiles = staged.files.filter(f => ASTParserEngine.isSourceFile(f));
      const stagedManifestFiles = staged.files.filter(f => !ASTParserEngine.isSourceFile(f) && isResolutionInput(f));
      const noSourceStaged = stagedSourceFiles.length === 0;
      const isStrict = options.strict || config.settings.enforcement === "strict";

      if (noSourceStaged && stagedManifestFiles.length === 0) {
        const message = "No source files staged; boundary check skipped.";
        if (options.json) {
          console.log(JSON.stringify({ status: "clean", skipped: true, strict: isStrict, staged_files: staged.files, violations: [], message }, null, 2));
        } else {
          console.log(message);
        }
        return;
      }

      if (staged.resolution_issues.length && violations.length === 0) {
        const sample = staged.resolution_issues
          .slice(0, 5)
          .map(i => `${i.source.file} '${i.source.target}' (${i.reason})`)
          .join("; ");
        const message = noSourceStaged
          ? `No source files staged (config/manifest changed: ${stagedManifestFiles.join(", ")}); ${staged.resolution_issues.length} workspace import(s) have incomplete resolution (${sample}).`
          : `Staged import resolution is incomplete (${staged.resolution_issues.length} issue(s): ${sample}); approval is unknown.`;
        console.warn(
          options.json
            ? JSON.stringify({
                status: "unknown",
                staged_files: staged.files,
                staged_source_files_count: stagedSourceFiles.length,
                staged_manifest_files: stagedManifestFiles,
                resolution_issues: staged.resolution_issues,
                message,
              })
            : message
        );
        if (isStrict) process.exitCode = 1;
        return;
      }

      if (noSourceStaged && violations.length === 0) {
        const message = `No source files staged (config/manifest checked: ${stagedManifestFiles.join(", ")}); all domain boundaries clean.`;
        if (options.json) {
          console.log(JSON.stringify({ status: "clean", strict: isStrict, staged_files: staged.files, staged_manifest_files: stagedManifestFiles, violations: [], message }, null, 2));
        } else {
          console.log(`✓ ${message}`);
        }
        return;
      }
    } else {
      await new IngestionPipeline(repo, workspaceRoot).run(config, { verifyContent: true });
      const { payload } = await evaluateBoundary(evaluator, config, { scope: "all" }, repo, workspaceRoot);
      if ("unsupported_files" in payload) {
        throw new Error(`Cannot complete boundary audit: unsupported source files: ${payload.unsupported_files.join(", ")}`);
      }
      if ("skipped_files" in payload) {
        throw new Error(`Cannot complete boundary audit: files exceed resource limits: ${payload.skipped_files.map(file => file.path).join(", ")}`);
      }
      violations = "violations" in payload ? payload.violations : [];
      if (payload.status === "unknown") {
        const strict = options.strict || config.settings.enforcement === "strict";
        console.warn(options.json ? JSON.stringify({
          status: payload.status,
          ...("relationships" in payload && { relationships: payload.relationships }),
          message: payload.message,
        }) : payload.message);
        if (strict) process.exitCode = 1;
        return;
      }
    }

    if (options.json) {
      const isStrict = options.strict || config.settings.enforcement === "strict";
      console.log(JSON.stringify({
        status: violations.length === 0 ? "clean" : "violations_found",
        strict: isStrict,
        violations,
      }, null, 2));
      if (violations.length > 0 && isStrict) process.exitCode = 1;
      return;
    }

    if (violations.length === 0) {
      console.log("✓ All domain boundaries are clean. Zero cross-domain leaks detected.");
      return;
    }

    const isStrict = options.strict || config.settings.enforcement === "strict";
    printBoundaryViolations(violations, isStrict);
  });
}
