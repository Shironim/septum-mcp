import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

export function ensureGitIgnore(cwd: string): void {
  const gitignorePath = path.join(cwd, ".gitignore");
  const entriesToEnsure = [".septum/*.db*", ".septum/"];

  let dbIgnoredByGit = false;
  let dirIgnoredByGit = false;
  let gitAvailable = false;

  try {
    execFileSync("git", ["check-ignore", "-q", ".septum/septum.db"], {
      cwd,
      stdio: "ignore",
    });
    dbIgnoredByGit = true;
    gitAvailable = true;
  } catch {
    try {
      execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
        cwd,
        stdio: "ignore",
      });
      gitAvailable = true;
    } catch {
      gitAvailable = false;
    }
  }

  if (gitAvailable) {
    try {
      execFileSync("git", ["check-ignore", "-q", ".septum/"], {
        cwd,
        stdio: "ignore",
      });
      dirIgnoredByGit = true;
    } catch {
      dirIgnoredByGit = false;
    }
  }

  if (fs.existsSync(gitignorePath)) {
    const content = fs.readFileSync(gitignorePath, "utf-8");
    const lines = content.split(/\r?\n/).map((l) => l.trim());
    const hasNegation = lines.some(
      (l) => l.startsWith("!") && l.includes(".septum"),
    );

    if (gitAvailable) {
      if (dbIgnoredByGit && dirIgnoredByGit && !hasNegation) {
        console.log("  ✓ .gitignore already configured for Septum.");
        return;
      }
      const activeRules = new Set(
        lines.filter((l) => l.length > 0 && !l.startsWith("#")),
      );
      const missingRules = entriesToEnsure.filter(
        (entry) => !activeRules.has(entry),
      );
      if (missingRules.length === 0) {
        console.log("  ✓ .gitignore already contains Septum rules.");
        return;
      }
      const addition = `\n# Septum local database and cache\n${missingRules.join("\n")}\n`;
      fs.appendFileSync(gitignorePath, addition, "utf-8");
      console.log(
        "  ✓ Updated .gitignore to exclude local SQLite cache (.septum/).",
      );
      return;
    }

    const activeRules = new Set(
      lines.filter((l) => l.length > 0 && !l.startsWith("#")),
    );
    const missing = entriesToEnsure.filter((entry) => {
      if (activeRules.has(entry)) return false;
      if (
        entry === ".septum/" &&
        (activeRules.has(".septum") ||
          activeRules.has("/.septum") ||
          activeRules.has("/.septum/"))
      ) {
        return false;
      }
      return true;
    });

    if (missing.length > 0 || hasNegation) {
      const toAdd = missing.length > 0 ? missing : entriesToEnsure;
      const addition = `\n# Septum local database and cache\n${toAdd.join("\n")}\n`;
      fs.appendFileSync(gitignorePath, addition, "utf-8");
      console.log(
        "  ✓ Updated .gitignore to exclude local SQLite cache (.septum/).",
      );
    } else {
      console.log("  ✓ .gitignore already configured for Septum.");
    }
  } else {
    fs.writeFileSync(
      gitignorePath,
      `# Septum local database and cache\n${entriesToEnsure.join("\n")}\n`,
      "utf-8",
    );
    console.log(
      "  ✓ Created .gitignore excluding local SQLite cache (.septum/).",
    );
  }
}

export interface GitHookInstallResult {
  status:
    | "installed"
    | "already_installed"
    | "updated"
    | "preserved_user_hook"
    | "skipped_no_git"
    | "degraded";
  path?: string;
  message: string;
  isActive?: boolean;
}

function resolveGitHooksDir(cwd: string): string {
  const gitEntry = path.join(cwd, ".git");

  // 1. Try resolving using git rev-parse --git-path hooks
  try {
    const rawPath = execFileSync("git", ["rev-parse", "--git-path", "hooks"], {
      cwd,
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (rawPath) {
      return path.resolve(cwd, rawPath);
    }
  } catch {
    // Git CLI failed or not available in PATH; proceed with fallback
  }

  // Fallback if .husky exists in mock/non-git fixture
  const huskyCandidate = path.join(cwd, ".husky");
  if (fs.existsSync(huskyCandidate)) {
    return huskyCandidate;
  }

  // 2. Filesystem fallback: inspect .git entry
  try {
    const stat = fs.statSync(gitEntry);
    if (stat.isDirectory()) {
      return path.join(gitEntry, "hooks");
    }
    if (stat.isFile()) {
      const gitContent = fs.readFileSync(gitEntry, "utf-8");
      const match = gitContent.match(/^gitdir:\s*(.+)$/m);
      if (match && match[1] !== undefined) {
        const gitDirTarget = path.resolve(cwd, match[1].trim());
        const commondirFile = path.join(gitDirTarget, "commondir");
        if (fs.existsSync(commondirFile)) {
          const commonRel = fs.readFileSync(commondirFile, "utf-8").trim();
          return path.join(path.resolve(gitDirTarget, commonRel), "hooks");
        }
        return path.join(gitDirTarget, "hooks");
      }
    }
  } catch {
    // Ignore fallback errors
  }

  return path.join(gitEntry, "hooks");
}

export function installGitHook(
  cwd: string,
  force: boolean = false,
): GitHookInstallResult {
  const gitDir = path.join(cwd, ".git");
  if (!fs.existsSync(gitDir)) {
    console.log(
      "  ⚠ No .git directory found. Skipping pre-commit hook installation.",
    );
    return {
      status: "skipped_no_git",
      message:
        "No .git directory found. Skipping pre-commit hook installation.",
      isActive: false,
    };
  }

  const hooksDir = resolveGitHooksDir(cwd);
  const huskyDir = path.join(cwd, ".husky");
  const resolvedHooksDir = path.resolve(hooksDir);
  const resolvedHuskyDir = path.resolve(huskyDir);
  const isHuskyActive =
    fs.existsSync(huskyDir) &&
    (resolvedHooksDir === resolvedHuskyDir ||
      resolvedHooksDir.startsWith(resolvedHuskyDir + path.sep));

  const ensureExecutable = (filePath: string): boolean => {
    try {
      const stat = fs.statSync(filePath);
      if ((stat.mode & 0o111) === 0) {
        fs.chmodSync(filePath, 0o755);
      }
      return (fs.statSync(filePath).mode & 0o111) !== 0;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `  Notice: Could not set executable permission on '${filePath}': ${message}`,
      );
      return false;
    }
  };

  const workspaceCd = `cd '${cwd.replace(/'/g, "'\\''")}' || exit 1`;
  if (isHuskyActive) {
    const huskyPreCommit = path.join(huskyDir, "pre-commit");
    const hookCommand = `# Septum deterministic boundary pre-commit hook
${workspaceCd}
if [ -f "./bin/septum.ts" ] && command -v bun >/dev/null 2>&1; then
  bun run ./bin/septum.ts check --staged || exit $?
elif command -v septum >/dev/null 2>&1; then
  septum check --staged || exit $?
elif [ -f "./node_modules/.bin/septum" ]; then
  ./node_modules/.bin/septum check --staged || exit $?
elif command -v bunx >/dev/null 2>&1; then
  bunx septum check --staged || exit $?
fi`;
    let huskyStatus: "installed" | "updated" | "already_installed" =
      "installed";
    if (fs.existsSync(huskyPreCommit)) {
      const existing = fs.readFileSync(huskyPreCommit, "utf-8");
      if (
        !existing.includes("septum check") &&
        !existing.includes("Septum deterministic boundary pre-commit hook")
      ) {
        fs.appendFileSync(huskyPreCommit, `\n${hookCommand}\n`, "utf-8");
        huskyStatus = "updated";
      } else if (force) {
        const septumBlockRegex =
          /# Septum deterministic boundary pre-commit hook[\s\S]*?\nfi/m;
        const legacySeptumLineRegex = /^.*septum\s+check.*$/m;
        let updated = existing;
        if (septumBlockRegex.test(existing)) {
          updated = existing.replace(septumBlockRegex, hookCommand);
        } else if (legacySeptumLineRegex.test(existing)) {
          updated = existing.replace(legacySeptumLineRegex, hookCommand);
        }
        if (updated !== existing) {
          fs.writeFileSync(huskyPreCommit, updated, "utf-8");
          huskyStatus = "updated";
        } else {
          huskyStatus = "already_installed";
        }
      } else {
        huskyStatus = "already_installed";
      }
    } else {
      fs.writeFileSync(
        huskyPreCommit,
        `#!/usr/bin/env sh\n${hookCommand}\n`,
        "utf-8",
      );
    }

    const execOk = ensureExecutable(huskyPreCommit);
    console.log("  ✓ Installed pre-commit hook in .husky/pre-commit.");
    return {
      status: huskyStatus,
      path: huskyPreCommit,
      message: "Configured pre-commit hook in .husky/pre-commit.",
      isActive: execOk,
    };
  }

  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const preCommitHook = path.join(hooksDir, "pre-commit");
  const displayPath = path.relative(cwd, preCommitHook);
  const hookScript = `#!/usr/bin/env sh
# Septum deterministic boundary pre-commit hook
${workspaceCd}
echo "[Septum Hook] Auditing staged changes against domain boundaries..."

if command -v bun >/dev/null 2>&1 && [ -f "./bin/septum.ts" ]; then
  bun run ./bin/septum.ts check --staged
elif command -v septum >/dev/null 2>&1; then
  septum check --staged
elif [ -f "./node_modules/.bin/septum" ]; then
  ./node_modules/.bin/septum check --staged
elif command -v bunx >/dev/null 2>&1; then
  bunx septum check --staged
else
  echo "[Septum Hook] Notice: Septum executable not found. Skipping boundary check."
fi
`;

  if (fs.existsSync(preCommitHook)) {
    const existingContent = fs.readFileSync(preCommitHook, "utf-8");
    const hasSeptumCommand =
      existingContent.includes("septum check --staged") ||
      existingContent.includes("bun run ./bin/septum.ts check --staged");
    const hasSeptumMarker = existingContent.includes(
      "Septum deterministic boundary pre-commit hook",
    );

    if (!hasSeptumCommand && !hasSeptumMarker) {
      const isVerityManagedHook =
        existingContent.includes("# verity-managed: verify-gate pre-commit") ||
        existingContent.includes("verity hook verify-gate");
      if (isVerityManagedHook) {
        const septumBlock = hookScript.replace(/^#![^\n]+\n/, "").trim();
        const verityMarker = "# verity-managed: verify-gate pre-commit";
        let chained: string;
        if (
          existingContent.includes("exec ") &&
          existingContent.includes(verityMarker)
        ) {
          // Insert Septum before Verity so legacy `exec verity ...` hooks still run both checks.
          chained = existingContent.replace(
            verityMarker,
            `${septumBlock}\n\n${verityMarker}`,
          );
        } else {
          const separator = existingContent.endsWith("\n") ? "\n" : "\n\n";
          chained = `${existingContent}${separator}${septumBlock}\n`;
        }
        fs.writeFileSync(preCommitHook, chained, "utf-8");
        const execOk = ensureExecutable(preCommitHook);
        console.log(
          `  ✓ Chained Septum pre-commit hook with existing Verity hook at '${displayPath}'.`,
        );
        return {
          status: "updated",
          path: preCommitHook,
          message: `Chained Septum pre-commit hook with existing Verity hook at '${displayPath}'.`,
          isActive: execOk,
        };
      }
      console.warn(
        `  ⚠ Existing non-Septum pre-commit hook detected at '${displayPath}'. Preserving existing hook.`,
      );
      return {
        status: "preserved_user_hook",
        path: preCommitHook,
        message: `Existing non-Septum pre-commit hook detected at '${displayPath}'. Preserving existing hook.`,
        isActive: false,
      };
    }

    const septumBlockRegex =
      /# Septum deterministic boundary pre-commit hook[\s\S]*?\nfi/m;
    const contentWithoutSeptum = existingContent
      .replace(septumBlockRegex, "")
      .replace(/^#!.*$/m, "")
      .replace(/echo\s+["'][^"']*Septum[^"']*["']/g, "")
      .replace(/^[ \t]*septum\s+check\s+--staged[^\r\n]*/gm, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));

    const isCustomizedSeptumOnly =
      hasSeptumMarker &&
      contentWithoutSeptum.every(
        (line) => line.includes("CUSTOM_SEPTUM") || line.includes("echo"),
      );

    const isMixedUserHook =
      contentWithoutSeptum.length > 0 && !isCustomizedSeptumOnly;

    if (isMixedUserHook) {
      if (!force) {
        const execOk = ensureExecutable(preCommitHook);
        console.log(
          `  ✓ Septum pre-commit hook is active in mixed user hook at '${displayPath}'.`,
        );
        return {
          status: "already_installed",
          path: preCommitHook,
          message: `Septum pre-commit hook is already installed in mixed hook at '${displayPath}'.`,
          isActive: execOk,
        };
      } else {
        let updated = existingContent;
        if (septumBlockRegex.test(existingContent)) {
          updated = existingContent.replace(
            septumBlockRegex,
            hookScript.replace(/^#![^\n]+\n/, "").trim(),
          );
        } else {
          updated = existingContent.replace(
            /^.*septum\s+check\s+--staged.*$/m,
            hookScript.replace(/^#![^\n]+\n/, "").trim(),
          );
        }
        fs.writeFileSync(preCommitHook, updated, "utf-8");
        const execOk = ensureExecutable(preCommitHook);
        console.log(
          `  ✓ Force-regenerated Septum block in mixed pre-commit hook at '${displayPath}' (--force).`,
        );
        return {
          status: "updated",
          path: preCommitHook,
          message: `Force-regenerated Septum block in mixed pre-commit hook at '${displayPath}'.`,
          isActive: execOk,
        };
      }
    }

    if (existingContent.trim() === hookScript.trim() && !force) {
      const execOk = ensureExecutable(preCommitHook);
      console.log(
        `  ✓ Septum pre-commit hook is already installed at '${displayPath}'.`,
      );
      return {
        status: "already_installed",
        path: preCommitHook,
        message: `Septum pre-commit hook is already installed at '${displayPath}'.`,
        isActive: execOk,
      };
    }

    fs.writeFileSync(preCommitHook, hookScript, "utf-8");
    const execOk = ensureExecutable(preCommitHook);
    const actionDesc = force ? "Force-regenerated" : "Updated";
    console.log(
      `  ✓ ${actionDesc} Septum pre-commit hook at '${displayPath}'${force ? " (--force)" : ""}.`,
    );
    return {
      status: "updated",
      path: preCommitHook,
      message: `${actionDesc} Septum pre-commit hook at '${displayPath}'.`,
      isActive: execOk,
    };
  }

  fs.writeFileSync(preCommitHook, hookScript, "utf-8");
  const execOk = ensureExecutable(preCommitHook);
  console.log(
    `  ✓ Installed executable git pre-commit hook at '${displayPath}'.`,
  );
  return {
    status: "installed",
    path: preCommitHook,
    message: `Installed executable git pre-commit hook at '${displayPath}'.`,
    isActive: execOk,
  };
}
