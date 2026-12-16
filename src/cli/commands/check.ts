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
  baseline?: boolean;
  saveBaseline?: boolean;
  clearBaseline?: boolean;
  force?: boolean;
}

function printBoundaryViolations(
  violations: BoundaryViolation[],
  isStrict: boolean,
): void {
  const log = isStrict ? console.error : console.warn;
  const bullet = isStrict ? "✕" : "•";
  log(
    isStrict
      ? `\n[Septum Boundary Violation] Found ${violations.length} boundary violation(s) [STRICT MODE - BLOCKED]:\n`
      : `\n[Septum Boundary Advisory] Found ${violations.length} boundary advisory item(s) (enforcement: warn - non-blocking):\n`,
  );
  for (const v of violations) {
    log(`  ${bullet} [${v.rule.toUpperCase()}] at ${v.file}:${v.line}`);
    log(`    Source Domain:  ${v.source_domain}`);
    log(`    Target Domain:  ${v.target_domain}`);
    log(`    Import Target:  ${v.imported_target}`);
    log(`    Message:        ${v.message}\n`);
  }
  if (isStrict) {
    console.error(
      "[Septum Failure] Process terminated with exit code 1 due to boundary violations in strict mode.",
    );
    process.exitCode = 1;
  } else {
    console.warn(
      "[Septum Advisory Notice] Staged changes allowed (exit code 0). To block commits on boundary violations, configure 'enforcement: \"strict\"' in septum settings or pass '--strict'.\n",
    );
  }
}

export async function handleCheckCommand(
  optionsOrStrict?: boolean | CheckCommandOptions,
): Promise<void> {
  const options: CheckCommandOptions =
    typeof optionsOrStrict === "boolean"
      ? { strict: optionsOrStrict }
      : optionsOrStrict || {};

  const baselineFlagCount = [
    options.baseline,
    options.saveBaseline,
    options.clearBaseline,
  ].filter(Boolean).length;
  if (baselineFlagCount > 1) {
    throw new Error(
      "Use only one of --baseline, --save-baseline, or --clear-baseline per check invocation.",
    );
  }
  if (options.force && !options.saveBaseline) {
    throw new Error(
      "--force on 'septum check' is only valid together with --save-baseline.",
    );
  }
  if (options.staged && (options.saveBaseline || options.clearBaseline)) {
    throw new Error(
      "--save-baseline and --clear-baseline cannot be combined with --staged.",
    );
  }

  const snapshotAction: "save" | "diff" | "clear" | undefined =
    options.saveBaseline
      ? "save"
      : options.clearBaseline
        ? "clear"
        : options.baseline
          ? "diff"
          : undefined;

  if (!options.json) {
    console.log(
      options.staged
        ? "[Septum] Auditing git staged files against domain boundaries..."
        : snapshotAction === "save"
          ? "[Septum] Saving codebase boundary baseline snapshot..."
          : snapshotAction === "clear"
            ? "[Septum] Clearing boundary baseline snapshot..."
            : snapshotAction === "diff"
              ? "[Septum] Auditing codebase boundaries against saved baseline..."
              : "[Septum] Running codebase boundary integrity check...",
    );
  }

  await withWorkspaceDb({}, async ({ workspaceRoot, config, repo }) => {
    const effectiveConfig = options.strict
      ? {
          ...config,
          settings: { ...config.settings, enforcement: "strict" as const },
        }
      : config;
    const evaluator = new BoundaryEvaluator(
      repo,
      new ModuleResolver(workspaceRoot, repo),
    );
    let violations: BoundaryViolation[] = [];
    const isStrict =
      options.strict || effectiveConfig.settings.enforcement === "strict";

    const totalDomains = Object.keys(effectiveConfig.domains).length;
    if (!options.staged && snapshotAction !== "clear" && totalDomains === 0) {
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              status: "not_indexed",
              strict: isStrict,
              violations: [],
              message:
                "No domains registered in workspace. Run 'septum init' first to discover and register domains.",
            },
            null,
            2,
          ),
        );
      } else {
        console.warn(
          "[Septum Warning] No domains registered in workspace. Run 'septum init' first to discover and register domains.",
        );
      }
      if (isStrict) process.exitCode = 1;
      return;
    }

    if (options.staged && snapshotAction === "diff") {
      const { payload } = await evaluateBoundary(
        evaluator,
        effectiveConfig,
        {
          scope: "staged",
          staged: true,
          ...(options.domain ? { domain: options.domain } : {}),
          snapshot: "diff",
        },
        repo,
        workspaceRoot,
      );
      renderCliBaselineOrUnknown(
        payload as Record<string, unknown>,
        isStrict,
        Boolean(options.json),
      );
      return;
    }

    if (options.staged) {
      const staged = await auditStagedFiles(
        evaluator,
        effectiveConfig,
        workspaceRoot,
        repo,
      );
      violations = staged.violations;
      const stagedSourceFiles = staged.files.filter((f) =>
        ASTParserEngine.isSourceFile(f),
      );
      const stagedManifestFiles = staged.files.filter(
        (f) => !ASTParserEngine.isSourceFile(f) && isResolutionInput(f),
      );
      const noSourceStaged = stagedSourceFiles.length === 0;

      if (noSourceStaged && stagedManifestFiles.length === 0) {
        const message = "No source files staged; boundary check skipped.";
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                status: "clean",
                skipped: true,
                strict: isStrict,
                staged_files: staged.files,
                violations: [],
                message,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(message);
        }
        return;
      }

      if (staged.resolution_issues.length && violations.length === 0) {
        const unstagedIssues = staged.resolution_issues.filter(
          (i) => i.reason === "unstaged_target",
        );
        const otherIssues = staged.resolution_issues.filter(
          (i) => i.reason !== "unstaged_target",
        );
        const sample = staged.resolution_issues
          .slice(0, 5)
          .map((i) => `${i.source.file} '${i.source.target}' (${i.reason})`)
          .join("; ");
        let message: string;
        if (noSourceStaged) {
          message = `No source files staged (config/manifest changed: ${stagedManifestFiles.join(", ")}); ${staged.resolution_issues.length} workspace import(s) have incomplete resolution (${sample}).`;
        } else if (unstagedIssues.length > 0 && otherIssues.length === 0) {
          message = `Staged import resolution is incomplete: ${unstagedIssues.length} import(s) target unstaged working-tree file(s) (${sample}). Stage the referenced file(s) together with this commit or verify your split-commit boundary.`;
        } else if (unstagedIssues.length > 0) {
          message = `Staged import resolution is incomplete (${unstagedIssues.length} unstaged working-tree target(s), ${otherIssues.length} other issue(s): ${sample}); approval is unknown.`;
        } else {
          message = `Staged import resolution is incomplete (${staged.resolution_issues.length} issue(s): ${sample}); approval is unknown.`;
        }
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
            : message,
        );
        if (isStrict) process.exitCode = 1;
        return;
      }

      if (noSourceStaged && violations.length === 0) {
        const message = `No source files staged (config/manifest checked: ${stagedManifestFiles.join(", ")}); all domain boundaries clean.`;
        if (options.json) {
          console.log(
            JSON.stringify(
              {
                status: "clean",
                strict: isStrict,
                staged_files: staged.files,
                staged_manifest_files: stagedManifestFiles,
                violations: [],
                message,
              },
              null,
              2,
            ),
          );
        } else {
          console.log(`✓ ${message}`);
        }
        return;
      }
    } else {
      if (snapshotAction !== "clear") {
        await new IngestionPipeline(repo, workspaceRoot).run(config, {
          verifyContent: true,
        });
      }
      const { payload } = await evaluateBoundary(
        evaluator,
        effectiveConfig,
        {
          scope: options.domain ? "domain" : "all",
          ...(options.domain ? { domain: options.domain } : {}),
          ...(snapshotAction ? { snapshot: snapshotAction } : {}),
          ...(options.force ? { force_baseline: true } : {}),
        },
        repo,
        workspaceRoot,
      );

      if (snapshotAction) {
        renderCliBaselineOrUnknown(
          payload as Record<string, unknown>,
          isStrict,
          Boolean(options.json),
        );
        return;
      }

      if (
        "unsupported_files" in payload &&
        Array.isArray(payload.unsupported_files)
      ) {
        throw new Error(
          `Cannot complete boundary audit: unsupported source files: ${payload.unsupported_files.join(", ")}`,
        );
      }
      if ("skipped_files" in payload && Array.isArray(payload.skipped_files)) {
        const skippedFiles = payload.skipped_files as Array<{ path: string }>;
        throw new Error(
          `Cannot complete boundary audit: files exceed resource limits: ${skippedFiles.map((file) => file.path).join(", ")}`,
        );
      }
      violations =
        "violations" in payload && Array.isArray(payload.violations)
          ? payload.violations
          : [];
      if (payload.status === "unknown") {
        const unknownPayload = payload as {
          status: string;
          relationships?: unknown;
          unclassified_folders?: unknown;
          next?: string[];
          message: string;
        };
        if (options.json) {
          console.warn(
            JSON.stringify({
              status: unknownPayload.status,
              ...(unknownPayload.relationships
                ? { relationships: unknownPayload.relationships }
                : {}),
              ...(unknownPayload.unclassified_folders
                ? { unclassified_folders: unknownPayload.unclassified_folders }
                : {}),
              ...(unknownPayload.next ? { next: unknownPayload.next } : {}),
              message: unknownPayload.message,
            }),
          );
        } else {
          console.warn(unknownPayload.message);
          if (unknownPayload.next?.length) {
            for (const hint of unknownPayload.next) {
              console.warn(`  Next: ${hint}`);
            }
          }
        }
        if (isStrict) process.exitCode = 1;
        return;
      }
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            status: violations.length === 0 ? "clean" : "violations_found",
            strict: isStrict,
            violations,
          },
          null,
          2,
        ),
      );
      if (violations.length > 0 && isStrict) process.exitCode = 1;
      return;
    }

    if (violations.length === 0) {
      console.log(
        "✓ All domain boundaries are clean. Zero cross-domain leaks detected.",
      );
      return;
    }

    printBoundaryViolations(violations, isStrict);
  });
}

function renderCliBaselineOrUnknown(
  payload: Record<string, any>,
  isStrict: boolean,
  json: boolean,
): void {
  if (payload.status === "unknown") {
    if (json) {
      console.warn(JSON.stringify({ ...payload, strict: isStrict }, null, 2));
    } else {
      console.warn(
        payload.message ?? "Boundary baseline operation could not complete.",
      );
      if (Array.isArray(payload.next)) {
        for (const hint of payload.next) {
          console.warn(`  Next: ${hint}`);
        }
      }
    }
    if (isStrict) process.exitCode = 1;
    return;
  }

  if (
    payload.snapshot_action === "save" ||
    payload.snapshot_action === "clear"
  ) {
    if (json) {
      console.log(JSON.stringify({ ...payload, strict: isStrict }, null, 2));
    } else {
      console.log(`✓ ${payload.message}`);
    }
    return;
  }

  const newViolations: BoundaryViolation[] = Array.isArray(
    payload.new_violations,
  )
    ? payload.new_violations
    : Array.isArray(payload.violations)
      ? payload.violations
      : [];
  const baselineViolations: BoundaryViolation[] = Array.isArray(
    payload.baseline_violations,
  )
    ? payload.baseline_violations
    : [];
  const resolvedViolations: unknown[] = Array.isArray(
    payload.resolved_violations,
  )
    ? payload.resolved_violations
    : [];

  if (json) {
    console.log(
      JSON.stringify(
        {
          ...payload,
          status: newViolations.length === 0 ? "clean" : "violations_found",
          strict: isStrict,
        },
        null,
        2,
      ),
    );
    if (newViolations.length > 0 && isStrict) process.exitCode = 1;
    return;
  }

  if (baselineViolations.length > 0) {
    console.warn(
      `\n[Septum Baseline Advisory] ${baselineViolations.length} pre-existing baseline violation(s) remain as tech debt (non-blocking):`,
    );
    for (const v of baselineViolations.slice(0, 5)) {
      console.warn(
        `  • [${v.rule.toUpperCase()}] ${v.file}:${v.line} (${v.source_domain} -> ${v.target_domain})`,
      );
    }
    if (baselineViolations.length > 5) {
      console.warn(
        `  ... and ${baselineViolations.length - 5} more baseline violation(s).`,
      );
    }
  }
  if (resolvedViolations.length > 0) {
    console.log(
      `\n✓ Resolved ${resolvedViolations.length} baseline violation(s) since snapshot.`,
    );
  }

  if (newViolations.length === 0) {
    console.log(
      `✓ Zero new boundary violations against baseline '${payload.snapshot_key ?? "all"}'.`,
    );
    return;
  }

  printBoundaryViolations(newViolations, isStrict);
}
