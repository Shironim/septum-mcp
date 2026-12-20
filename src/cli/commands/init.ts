import * as fs from "node:fs";
import * as path from "node:path";
import { handleSyncCommand } from "./sync.ts";
import { createSyncProgressReporter } from "./sync-progress.ts";
import { TopologyDetector } from "../../core/discovery/topology-detector.ts";
import { SeptumDatabase } from "../../core/database/client.ts";
import { SeptumRepository } from "../../core/database/repository.ts";
import { ConfigLoader, resolveDatabasePath } from "../../core/config/loader.ts";
import { resolveWorkspaceRoot } from "../../core/resolver/path-resolver.ts";

import { promptSelectHarnesses } from "../ui/prompts.ts";
import {
  configureHarness,
  SUPPORTED_HARNESSES,
} from "../scaffold/harness-config.ts";
import { ensureGitIgnore, installGitHook } from "../scaffold/git-hooks.ts";

export { ensureGitIgnore, installGitHook };

export interface InitCommandOptions {
  cwd?: string;
  force?: boolean;
  yes?: boolean;
  harnesses?: string[];
}

export async function handleInitCommand(
  forceOrOptions: boolean | InitCommandOptions = false,
): Promise<void> {
  const opts: InitCommandOptions =
    typeof forceOrOptions === "boolean"
      ? { force: forceOrOptions }
      : forceOrOptions;
  const force = Boolean(opts.force);
  const yes = Boolean(opts.yes);
  const requestedHarnesses = opts.harnesses;
  if (requestedHarnesses && requestedHarnesses.length > 0) {
    const validIds = new Set(SUPPORTED_HARNESSES.map((h) => h.id));
    const invalid = requestedHarnesses.filter((id) => !validIds.has(id));
    if (invalid.length > 0) {
      throw new Error(
        `Unknown harness ID(s): ${invalid.join(", ")}. Supported harnesses: ${SUPPORTED_HARNESSES.map((h) => h.id).join(", ")}.`,
      );
    }
  }
  const targetCwd = path.resolve(opts.cwd ?? process.cwd());
  if (!fs.existsSync(targetCwd)) {
    throw new Error(`Target workspace directory does not exist: ${targetCwd}`);
  }
  if (!fs.statSync(targetCwd).isDirectory()) {
    throw new Error(`Target workspace path is not a directory: ${targetCwd}`);
  }
  const workspaceRoot = resolveWorkspaceRoot(targetCwd);
  const septumDir = path.join(workspaceRoot, ".septum");
  if (!fs.existsSync(septumDir)) {
    fs.mkdirSync(septumDir, { recursive: true });
  }
  const dbPath = resolveDatabasePath(workspaceRoot);

  console.log(
    "\n\x1b[36m◆\x1b[0m  \x1b[1mSeptum Architecture Guard & SSOT Initializer\x1b[0m\n\x1b[36m│\x1b[0m",
  );
  console.log(`\x1b[36m│\x1b[0m  Workspace: ${workspaceRoot}`);

  // 1. Auto-discover project topology and persist to SQLite SSOT
  console.log(
    "\x1b[36m◇\x1b[0m  Analyzing codebase topology, modular boundaries, and deployment infrastructure...",
  );
  const db = new SeptumDatabase(dbPath);
  try {
    const repo = new SeptumRepository(db.raw);
    const existingDomains = repo.getAllDomains();
    const domains =
      existingDomains.length > 0 && !force
        ? ConfigLoader.loadFromRepository(repo).domains
        : TopologyDetector.discoverAndPersist(repo, workspaceRoot, force);
    const domainNames = Object.keys(domains);
    console.log(
      `\x1b[36m│\x1b[0m  \x1b[32m✓\x1b[0m Discovered and registered ${domainNames.length} domain(s) in SQLite SSOT:`,
    );
    for (const [name, domain] of Object.entries(domains)) {
      console.log(
        `\x1b[36m│\x1b[0m    - \x1b[1m${name}\x1b[0m: root -> '${domain.root}'`,
      );
    }
    const scanned = JSON.parse(repo.getMeta("scanned_folders") || "[]");
    const ignored = JSON.parse(repo.getMeta("ignored_folders") || "[]");
    if (scanned.length > 0) {
      console.log(
        `\x1b[36m│\x1b[0m  \x1b[32m✓\x1b[0m Mapped source directories to analyze: ${scanned.join(", ")}`,
      );
    }
    if (ignored.length > 0) {
      console.log(
        `\x1b[36m│\x1b[0m  \x1b[32m✓\x1b[0m Excluded non-source, build, and vendor directories: ${ignored.join(", ")}`,
      );
    }
  } finally {
    db.close();
  }
  console.log("\x1b[36m│\x1b[0m");

  // 2. AI Agent Harness Selection (explicit --harness, --yes defaults, or interactive prompt)
  const selectedHarnesses =
    requestedHarnesses && requestedHarnesses.length > 0
      ? Array.from(new Set(requestedHarnesses))
      : yes
        ? SUPPORTED_HARNESSES.filter((h) => h.selectedByDefault).map(
            (h) => h.id,
          )
        : await promptSelectHarnesses(SUPPORTED_HARNESSES);

  // 3. Configure local project artifacts
  const forceNotice = force
    ? " (force regeneration of Septum-owned artifacts)"
    : "";
  console.log(
    `\x1b[36m◇\x1b[0m  Configuring project architectural rules & agent integrations${forceNotice}...`,
  );
  ensureGitIgnore(workspaceRoot);
  const hookResult = installGitHook(workspaceRoot, force);

  const configuredFiles: string[] = [];
  const harnessErrors: Array<{ harness: string; error: string }> = [];
  for (const harnessId of selectedHarnesses) {
    const outErrs: string[] = [];
    const file = configureHarness(harnessId, workspaceRoot, force, outErrs);
    if (file) configuredFiles.push(file);
    for (const e of outErrs) {
      harnessErrors.push({ harness: harnessId, error: e });
    }
  }
  if (configuredFiles.length > 0) {
    console.log(
      `\x1b[36m│\x1b[0m  \x1b[32m✓\x1b[0m Configured agent integrations for: ${configuredFiles.join(", ")}`,
    );
  }
  console.log("\x1b[36m│\x1b[0m");

  // 4. Run initial codebase ingestion
  console.log(
    "\x1b[36m◇\x1b[0m  Indexing codebase AST (Tree-Sitter) to build symbol table & dependency graph...",
  );
  const progressReporter = createSyncProgressReporter({
    prefix: "\x1b[36m│\x1b[0m  ",
  });
  try {
    await handleSyncCommand({
      workspaceRoot,
      dbPath,
      rebuild: true,
      quiet: true,
      onProgress: progressReporter.onProgress,
    });
    progressReporter.cleanup();
    console.log(
      "\x1b[36m│\x1b[0m  \x1b[32m✓\x1b[0m AST indexing completed successfully.",
    );
    console.log("\x1b[36m│\x1b[0m");

    // Inspect index coverage & unindexed files from SSOT
    let unsupportedFiles: string[] = [];
    let skippedFiles: Array<{ path: string; reason: string }> = [];
    let uncoveredFiles: string[] = [];
    let enforcementMode = "warn";
    const statusDb = new SeptumDatabase(dbPath);
    try {
      const statusRepo = new SeptumRepository(statusDb.raw);
      unsupportedFiles = JSON.parse(
        statusRepo.getMeta("unsupported_files") || "[]",
      );
      skippedFiles = JSON.parse(statusRepo.getMeta("skipped_files") || "[]");
      uncoveredFiles = JSON.parse(
        statusRepo.getMeta("uncovered_files") || "[]",
      );
      const loadedConfig = ConfigLoader.loadFromRepository(statusRepo);
      enforcementMode = loadedConfig.settings.enforcement || "warn";
    } finally {
      statusDb.close();
    }

    const hasPartialCoverage =
      unsupportedFiles.length > 0 ||
      skippedFiles.length > 0 ||
      uncoveredFiles.length > 0;
    if (hasPartialCoverage) {
      console.log(
        "\x1b[33m└  ⚠ Septum initialized with partial index coverage (see unindexed files below)\x1b[0m",
      );
      if (uncoveredFiles.length > 0) {
        console.log(
          `   • Uncovered source files outside registered domains (${uncoveredFiles.length} file(s)): ${uncoveredFiles.slice(0, 5).join(", ")}${uncoveredFiles.length > 5 ? "..." : ""}`,
        );
      }
      if (unsupportedFiles.length > 0) {
        console.log(
          `   • Unsupported parser/language (${unsupportedFiles.length} file(s)): ${unsupportedFiles.slice(0, 5).join(", ")}${unsupportedFiles.length > 5 ? "..." : ""}`,
        );
      }
      if (skippedFiles.length > 0) {
        console.log(
          `   • Exceeded resource limits (${skippedFiles.length} file(s) > 2 MiB): ${skippedFiles
            .map((f) => f.path)
            .slice(0, 5)
            .join(", ")}${skippedFiles.length > 5 ? "..." : ""}`,
        );
      }
    } else if (harnessErrors.length > 0) {
      console.log(
        "\x1b[33m└  ⚠ Septum initialized with incomplete harness integration\x1b[0m",
      );
      console.log(
        "   • The SQLite database and symbol catalog are ready, but some selected harness configurations failed:",
      );
      for (const err of harnessErrors) {
        console.log(`     - [${err.harness}] ${err.error}`);
      }
      process.exitCode = 1;
    } else {
      console.log(
        "\x1b[32m└  ✓ Septum initialization and configured source synchronization completed.\x1b[0m",
      );
    }

    if (hasPartialCoverage && harnessErrors.length > 0) {
      console.log(
        "   • Warning: Selected harness configurations also encountered errors:",
      );
      for (const err of harnessErrors) {
        console.log(`     - [${err.harness}] ${err.error}`);
      }
      process.exitCode = 1;
    }

    const isHookActive =
      (hookResult.status === "installed" ||
        hookResult.status === "already_installed" ||
        hookResult.status === "updated") &&
      hookResult.isActive !== false;

    if (isHookActive) {
      const isStrict = enforcementMode === "strict";
      const modeLabel = isStrict ? "blocking (strict)" : "audit-only (warn)";
      console.log(
        `   • Pre-commit hook is active in ${modeLabel} mode (runs 'septum check --staged' before each commit).`,
      );
      if (!isStrict) {
        console.log(
          "     Notice: Default 'warn' mode logs boundary violations without blocking commits. Configure 'enforcement: strict' in configuration to block.",
        );
      }
    } else if (hookResult.status === "preserved_user_hook") {
      console.log(
        "   • Notice: Existing non-Septum pre-commit hook was preserved. Septum git hook is not active.",
      );
    } else if (hookResult.status === "skipped_no_git") {
      console.log(
        "   • Notice: Git pre-commit hook was skipped (no .git repository found).",
      );
    } else {
      console.log(
        "   • Notice: Git pre-commit hook could not be set active (permission or configuration issue).",
      );
    }

    const harnessSummaryMap: Record<string, string> = {
      antigravity:
        "Antigravity skills & rules active in '.agents/' (hooks template saved in '.agents/hooks.json' for global copy)",
      claude:
        "Claude Code skills, boundary hooks, and MCP server active in '.claude/' and '.mcp.json'",
      codex:
        "Codex CLI skills, boundary hooks, and MCP server active in '.codex/'",
      opencode:
        "OpenCode skills, boundary plugin, and MCP server active in '.opencode/' and 'opencode.json'",
    };
    for (const hId of selectedHarnesses) {
      if (harnessSummaryMap[hId]) {
        console.log(`   • ${harnessSummaryMap[hId]}.`);
      }
    }
    if (selectedHarnesses.includes("antigravity")) {
      console.log("\n   ! Antigravity Global Scope Notice (IDE & CLI):");
      console.log(
        "     • Skills (.agents/skills/) and rules (.agents/rules/) work per project.",
      );
      console.log(
        "     • Hooks do NOT run per project: copy '.agents/hooks/' & '.agents/hooks.json' entries to your global Antigravity hooks config (~/.gemini/antigravity/ or ~/.gemini/antigravity-cli/).",
      );
      console.log(
        "     • MCP servers do NOT run per project: add to ~/.gemini/antigravity/mcp_config.json (IDE) or ~/.gemini/antigravity-cli/mcp_config.json (CLI):",
      );
      console.log(
        '       { "mcpServers": { "septum": { "command": "septum", "args": ["serve"] } } }',
      );
    }
    console.log(
      "   • MCP server is ready for AI coding agents via 'septum serve'.\n",
    );
  } catch (err: unknown) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    let failurePhase = "AST Ingestion Pipeline";
    let recoveryInstruction =
      "Inspect the error trace above, verify project settings, then run 'septum sync' to resume indexing.";

    if (
      rawMessage.includes("Cannot load Septum configuration") ||
      rawMessage.includes("JSON") ||
      rawMessage.includes("schema")
    ) {
      failurePhase = "Configuration Loading";
      recoveryInstruction =
        "Check and repair the configuration/metadata in '.septum/septum.db', then run 'septum sync' to rebuild the symbol catalog.";
    } else if (
      rawMessage.includes("resource limit") ||
      rawMessage.includes("exceeds")
    ) {
      failurePhase = "Resource Limit";
      recoveryInstruction =
        "Configure ignore patterns in '.septum/septum.db' for oversized files, then run 'septum sync'.";
    } else if (
      rawMessage.includes("database") ||
      rawMessage.includes("SQLite") ||
      rawMessage.includes("locked")
    ) {
      failurePhase = "Database Access";
      recoveryInstruction =
        "Ensure no other process is locking '.septum/septum.db', then run 'septum sync'.";
    } else if (
      rawMessage.includes("unsupported") ||
      rawMessage.includes("degraded")
    ) {
      failurePhase = "Parser";
      recoveryInstruction =
        "Review unsupported source files, then run 'septum sync'.";
    }

    console.error(`\x1b[31m│\x1b[0m`);
    console.error(
      `\x1b[31m│\x1b[0m  \x1b[1;31m✕ Initial codebase ingestion failed (${failurePhase})\x1b[0m`,
    );
    console.error(
      `\x1b[31m│\x1b[0m  \x1b[1mPartial Initialization State:\x1b[0m`,
    );
    console.error(
      `\x1b[31m│\x1b[0m    ✓ Codebase topology & environment plane: Registered in SQLite SSOT`,
    );
    console.error(
      `\x1b[31m│\x1b[0m    ✓ Harness configurations & project guards: Scaffolding complete`,
    );
    if (
      hookResult.status === "installed" ||
      hookResult.status === "already_installed" ||
      hookResult.status === "updated"
    ) {
      console.error(
        `\x1b[31m│\x1b[0m    ✓ Git pre-commit hook: Installed & active`,
      );
    } else if (hookResult.status === "preserved_user_hook") {
      console.error(
        `\x1b[31m│\x1b[0m    • Git pre-commit hook: Existing non-Septum hook preserved (Septum hook not active)`,
      );
    } else {
      console.error(
        `\x1b[31m│\x1b[0m    - Git pre-commit hook: Skipped (no .git repository found)`,
      );
    }
    console.error(
      `\x1b[31m│\x1b[0m    ✕ Symbol & dependency catalog: Incomplete`,
    );
    console.error(`\x1b[31m│\x1b[0m`);
    console.error(
      `\x1b[31m│\x1b[0m  \x1b[1;31mError Details:\x1b[0m ${rawMessage}`,
    );
    console.error(`\x1b[31m│\x1b[0m  \x1b[1;33mRecovery Instruction:\x1b[0m`);
    console.error(`\x1b[31m│\x1b[0m    ${recoveryInstruction}`);
    console.error(`\x1b[31m│\x1b[0m`);

    process.exitCode = 1;
    throw new Error(
      `Initial ingestion failed (${failurePhase}): ${rawMessage}. ${recoveryInstruction}`,
    );
  }
}
