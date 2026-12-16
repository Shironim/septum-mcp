import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  openSync,
  closeSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { assertPathContained } from "../resolver/path-resolver.ts";
import { readSourceFile } from "../resources/source-files.ts";
import { ModuleResolver } from "../resolver/module-resolver.ts";
import type { BoundaryEvaluator } from "./evaluator.ts";
import { RESOURCE_LIMITS } from "../resources/limits.ts";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function packageJsonDeclaresWorkspaces(absPath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(absPath, "utf8")) as {
      workspaces?: unknown;
    } | null;
    if (!parsed || typeof parsed !== "object") return false;
    if (Array.isArray(parsed.workspaces)) return parsed.workspaces.length > 0;
    if (parsed.workspaces && typeof parsed.workspaces === "object") {
      const packages = (parsed.workspaces as { packages?: unknown }).packages;
      return Array.isArray(packages) && packages.length > 0;
    }
    return false;
  } catch {
    return false;
  }
}

async function execGitText(
  cwd: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number } = {},
): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
  });
  return stdout;
}

async function execGitWithInput(
  cwd: string,
  args: string[],
  input: string,
  timeoutMs = 5000,
): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn("git", args, { cwd, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(
        new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolvePromise(Buffer.concat(chunks).toString("utf8"));
      } else {
        rejectPromise(
          new Error(
            Buffer.concat(errChunks).toString("utf8") ||
              `git exited with code ${code}`,
          ),
        );
      }
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when git exits early; the close handler reports the exit code/stderr.
    });
    child.stdin.end(input);
  });
}

async function execGitBatchToFile(
  cwd: string,
  args: string[],
  input: string,
  outputPath: string,
  timeoutMs = 30000,
): Promise<void> {
  const fd = openSync(outputPath, "w");
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn("git", args, { cwd, stdio: ["pipe", fd, "pipe"] });
      const errChunks: Buffer[] = [];
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectPromise(
          new Error(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolvePromise();
        } else {
          rejectPromise(
            new Error(
              Buffer.concat(errChunks).toString("utf8") ||
                `git exited with code ${code}`,
            ),
          );
        }
      });
      child.stdin?.on("error", () => {
        // Ignore EPIPE when git exits early; the close handler reports the exit code/stderr.
      });
      child.stdin?.end(input);
    });
  } finally {
    closeSync(fd);
  }
}
import { resolve, relative, join, dirname } from "node:path";
import type { ImportResolution, BoundaryViolation } from "../../types/index.ts";
import type { ValidatedSeptumConfig } from "../config/schema.ts";
import { ASTParserEngine } from "../parser/tree-sitter.ts";
import type { SeptumRepository } from "../database/repository.ts";
import { computeContentHash } from "../ingestion/hasher.ts";
import { PARSER_FINGERPRINT } from "../parser/language-capabilities.ts";
import { isResolutionInput } from "../resolver/interpretation-inputs.ts";
import { isAccountedResolutionStatus } from "../resolver/import-resolver.ts";

const MAX_NUXT_OVERLAY_DIRS = 50;
const MAX_NUXT_OVERLAY_FILES = 100;
const MAX_NUXT_OVERLAY_BYTES = 16 * 1024 * 1024;

function overlayNuxtTsConfigs(
  workspaceRoot: string,
  snapshotRoot: string,
  sourceFiles: string[],
): void {
  const candidateRelDirs = new Set<string>([""]);
  for (const file of sourceFiles) {
    if (
      /(?:^|\/)(?:tsconfig\.json|package\.json|nuxt\.config\.(?:ts|js|mts|mjs))$/i.test(
        file,
      )
    ) {
      const dir = dirname(file);
      candidateRelDirs.add(dir === "." ? "" : dir);
    }
  }

  let realWorkspaceRoot: string;
  try {
    realWorkspaceRoot = realpathSync(workspaceRoot);
  } catch {
    return;
  }

  let dirsChecked = 0;
  let filesCopied = 0;
  let bytesCopied = 0;

  for (const relDir of candidateRelDirs) {
    if (
      dirsChecked >= MAX_NUXT_OVERLAY_DIRS ||
      filesCopied >= MAX_NUXT_OVERLAY_FILES
    )
      break;
    const liveNuxtDir = resolve(workspaceRoot, relDir, ".nuxt");
    try {
      assertPathContained(liveNuxtDir, workspaceRoot, "Nuxt tsconfig dir");
      const dirStat = lstatSync(liveNuxtDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const realNuxtDir = realpathSync(liveNuxtDir);
      assertPathContained(
        realNuxtDir,
        realWorkspaceRoot,
        "Nuxt tsconfig realpath",
      );
      dirsChecked++;

      const entries = readdirSync(liveNuxtDir, { withFileTypes: true });
      for (const entry of entries) {
        if (filesCopied >= MAX_NUXT_OVERLAY_FILES) break;
        if (!/^tsconfig.*\.json$/i.test(entry.name)) continue;
        if (entry.isSymbolicLink() || !entry.isFile()) continue;

        const srcPath = resolve(liveNuxtDir, entry.name);
        assertPathContained(srcPath, liveNuxtDir, "Nuxt tsconfig file");
        const fileStat = lstatSync(srcPath);
        if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
        if (fileStat.size > RESOURCE_LIMITS.sourceBytes) continue;
        if (bytesCopied + fileStat.size > MAX_NUXT_OVERLAY_BYTES) continue;

        const destPath = resolve(snapshotRoot, relDir, ".nuxt", entry.name);
        assertPathContained(
          destPath,
          snapshotRoot,
          "Staged Nuxt tsconfig overlay",
        );
        if (existsSync(destPath)) continue;

        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, readFileSync(srcPath));
        filesCopied++;
        bytesCopied += fileStat.size;
      }
    } catch {
      // Ignore missing or inaccessible .nuxt directories.
    }
  }
}

export async function auditStagedFiles(
  evaluator: BoundaryEvaluator,
  config: ValidatedSeptumConfig,
  workspaceRoot: string,
  repo?: SeptumRepository,
): Promise<{
  files: string[];
  violations: BoundaryViolation[];
  resolution_issues: ImportResolution[];
  background_resolution_issues_count: number;
}> {
  const gitRoot = (
    await execGitText(workspaceRoot, ["rev-parse", "--show-toplevel"])
  ).trim();
  // Freeze the index as a Git tree. Every source/config/target is read from this tree.
  const [treeRaw, headShaRaw, emptyTreeRaw] = await Promise.all([
    execGitText(gitRoot, ["write-tree"], { timeout: 5000 }),
    execGitText(gitRoot, ["rev-parse", "--verify", "HEAD"], {
      timeout: 5000,
    }).catch(() => null),
    execGitWithInput(
      gitRoot,
      ["hash-object", "-t", "tree", "--stdin"],
      "",
      5000,
    ),
  ]);
  const tree = treeRaw.trim();
  const rawPrefix = relative(gitRoot, workspaceRoot).replace(/\\/g, "/");
  const prefix = rawPrefix === "." ? "" : rawPrefix;
  const inside = (file: string) =>
    !prefix || file === prefix || file.startsWith(prefix + "/");
  const currentHeadSha = headShaRaw ? headShaRaw.trim() : null;
  const hasHead = Boolean(currentHeadSha);
  const emptyTree = emptyTreeRaw.trim();
  const stagedPaths = async (filter: string) =>
    (
      await execGitText(
        gitRoot,
        [
          "diff-tree",
          "--root",
          "--no-commit-id",
          "-r",
          "--name-only",
          `--diff-filter=${filter}`,
          "-z",
          hasHead ? "HEAD" : emptyTree,
          tree,
        ],
        { timeout: 5000, maxBuffer: 10 * 1024 * 1024 },
      )
    )
      .split("\0")
      .filter(Boolean)
      .map((f) => f.replace(/\\/g, "/"))
      .filter(inside);
  const [rawFiles, rawDeleted] = await Promise.all([
    stagedPaths("ACMR"),
    stagedPaths("D"),
  ]);
  const files = rawFiles.map((file) =>
    (prefix ? relative(prefix, file) : file).replace(/\\/g, "/"),
  );
  const deleted = rawDeleted.map((file) =>
    (prefix ? relative(prefix, file) : file).replace(/\\/g, "/"),
  );
  if (files.length === 0 && deleted.length === 0) {
    return {
      files: [],
      violations: [],
      resolution_issues: [],
      background_resolution_issues_count: 0,
    };
  }
  const stagedOnly = new Set([...files, ...deleted]);
  if (
    ![...stagedOnly].some(
      (file) => ASTParserEngine.isSourceFile(file) || isResolutionInput(file),
    )
  ) {
    return {
      files: Array.from(stagedOnly),
      violations: [],
      resolution_issues: [],
      background_resolution_issues_count: 0,
    };
  }

  const scratch = mkdtempSync(join(tmpdir(), "septum-staged-"));
  const snapshot = join(scratch, "tree");
  try {
    mkdirSync(snapshot);
    const entries = (
      await execGitText(gitRoot, ["ls-tree", "-r", "-l", "-z", tree], {
        maxBuffer: 64 * 1024 * 1024,
      })
    )
      .split("\0")
      .filter(Boolean);
    if (entries.length > 200000)
      throw new Error("Staged view exceeds file-count limit (200000).");
    const indexedPaths: string[] = [];
    const blobs: Array<{ oid: string; file: string; size: number }> = [];
    for (const entry of entries) {
      const match =
        /^(\d+) (?:blob|commit) ([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      const [, mode, oid, sizeText, file] = match;
      // Only source and interpretation inputs need bytes in the parser snapshot.
      // Keep the complete path inventory so omitted assets cannot masquerade as source.
      indexedPaths.push(file!);
      const needed =
        ASTParserEngine.isSourceFile(file!) || isResolutionInput(file!);
      if (!needed) continue;
      if (!["100644", "100755"].includes(mode!))
        throw new Error(
          "Cannot certify staged view containing symlinks or submodules.",
        );
      const size = Number(sizeText);
      if (size > RESOURCE_LIMITS.sourceBytes)
        throw new Error("Staged view exceeds resource limits.");
      const destination = resolve(snapshot, file!);
      assertPathContained(destination, snapshot, "Staged path");
      blobs.push({ oid: oid!, file: file!, size });
    }
    const lastSyncedHead = repo?.getMeta("last_synced_git_sha") ?? "";
    const lastSyncedDirtyRaw = repo?.getMeta("last_synced_dirty_paths") ?? "[]";
    let hasSyncedDirtyPaths = false;
    try {
      const parsedDirty = JSON.parse(lastSyncedDirtyRaw);
      hasSyncedDirtyPaths =
        Array.isArray(parsedDirty) && parsedDirty.length > 0;
    } catch {
      hasSyncedDirtyPaths = true;
    }

    const parser = new ASTParserEngine();
    const interpretationChanged = [...files, ...deleted].some(
      isResolutionInput,
    );
    const changed = new Set(files);
    const canUseFastPath =
      !interpretationChanged &&
      repo?.getMeta("sync_state") === "complete" &&
      repo.getMeta("parser_revision") === PARSER_FINGERPRINT &&
      Boolean(currentHeadSha && lastSyncedHead === currentHeadSha) &&
      !hasSyncedDirtyPaths;

    // Go, Rust, Java, C#, and workspace-glob TS resolvers perform file reads or directory walks
    // that bypass virtualTree; materialize source blobs on disk for these repositories.
    const requiresDiskMaterialization =
      blobs.some(
        (b) =>
          /\.(?:go|rs|java|cs)$/i.test(b.file) ||
          /(?:^|\/)(?:go\.mod|Cargo\.toml|pom\.xml)$/i.test(b.file),
      ) ||
      (canUseFastPath &&
        blobs.some((b) => {
          if (!/(?:^|\/)package\.json$/i.test(b.file)) return false;
          const relFile = (prefix ? relative(prefix, b.file) : b.file).replace(
            /\\/g,
            "/",
          );
          return packageJsonDeclaresWorkspaces(resolve(workspaceRoot, relFile));
        }));

    const indexedFileSet = canUseFastPath
      ? new Set(repo!.getAllFiles().map((f) => f.path))
      : undefined;
    const unstagedModified = canUseFastPath
      ? new Set(
          (
            await execGitText(gitRoot, ["diff-files", "--name-only", "-z"], {
              timeout: 5000,
              maxBuffer: 10 * 1024 * 1024,
            })
          )
            .split("\0")
            .filter(Boolean)
            .map((f) => f.replace(/\\/g, "/"))
            .filter(inside)
            .map((f) => (prefix ? relative(prefix, f) : f).replace(/\\/g, "/")),
        )
      : undefined;

    const blobsToFetch: Array<{ oid: string; file: string; size: number }> = [];
    const placeholderFiles: string[] = [];
    let fetchBytes = 0;
    for (const blob of blobs) {
      const relFile = (
        prefix ? relative(prefix, blob.file) : blob.file
      ).replace(/\\/g, "/");
      const needsBytes =
        !canUseFastPath ||
        requiresDiskMaterialization ||
        changed.has(relFile) ||
        isResolutionInput(blob.file) ||
        isResolutionInput(relFile) ||
        !indexedFileSet!.has(relFile) ||
        unstagedModified!.has(relFile);
      if (needsBytes) {
        fetchBytes += blob.size;
        if (fetchBytes > 128 * 1024 * 1024)
          throw new Error("Staged view exceeds resource limits.");
        blobsToFetch.push(blob);
      } else {
        placeholderFiles.push(blob.file);
      }
    }

    const virtualFiles = new Set<string>();
    const virtualDirs = new Set<string>();
    for (const file of placeholderFiles) {
      const destination = resolve(snapshot, file);
      virtualFiles.add(destination);
      let dir = dirname(destination);
      while (dir.startsWith(snapshot) && !virtualDirs.has(dir)) {
        virtualDirs.add(dir);
        if (dir === snapshot) break;
        dir = dirname(dir);
      }
    }

    if (blobsToFetch.length > 0) {
      // One raw-blob process, spooled to disk to bound JS memory. checkout-index
      // applies smudge/EOL/encoding filters; archive applies export attributes.
      // Neither is a faithful raw index snapshot for parsing and resolution.
      const batchPath = join(scratch, "blobs");
      await execGitBatchToFile(
        gitRoot,
        ["cat-file", "--batch"],
        blobsToFetch.map((blob) => blob.oid + "\n").join(""),
        batchPath,
        30000,
      );
      const batch = Bun.file(batchPath);
      let offset = 0;
      for (const { oid, file, size } of blobsToFetch) {
        const header = `${oid} blob ${size}\n`;
        const length = header.length + size + 1;
        const record = Buffer.from(
          await batch.slice(offset, offset + length).arrayBuffer(),
        );
        if (
          record.length !== length ||
          record.subarray(0, header.length).toString() !== header ||
          record[length - 1] !== 10
        ) {
          throw new Error("Invalid staged blob batch.");
        }
        const destination = resolve(snapshot, file);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, record.subarray(header.length, length - 1));
        offset += length;
      }
    }
    const snapshotRoot = join(snapshot, prefix);
    const sourceFiles = indexedPaths
      .filter(inside)
      .map((file) =>
        (prefix ? relative(prefix, file) : file).replace(/\\/g, "/"),
      );
    overlayNuxtTsConfigs(workspaceRoot, snapshotRoot, sourceFiles);
    evaluator = evaluator.withResolver(
      new ModuleResolver(snapshotRoot, undefined, {
        batchCache: true,
        virtualTree: { files: virtualFiles, dirs: virtualDirs },
      }),
    );
    const violations: BoundaryViolation[] = [];
    const resolutionIssues: ImportResolution[] = [];
    let backgroundResolutionIssuesCount = 0;
    let workingTreeResolver: ModuleResolver | undefined;
    const stagedDependencies: ReturnType<
      SeptumRepository["getAllDependenciesWithDomains"]
    > = [];
    const stagedResolutions = new Map<string, ImportResolution>();
    const repoDepsByFile = canUseFastPath
      ? (() => {
          const map = new Map<
            string,
            ReturnType<SeptumRepository["getAllDependenciesWithDomains"]>
          >();
          for (const dep of repo!.getAllDependenciesWithDomains()) {
            const list = map.get(dep.source_file) ?? [];
            list.push(dep);
            map.set(dep.source_file, list);
          }
          return map;
        })()
      : undefined;

    for (const file of sourceFiles) {
      const sourceDomain = evaluator.resolveSourceDomain(file, config);
      if (!ASTParserEngine.isSourceFile(file) || !sourceDomain) continue;
      let dependencies: Array<{
        target: string;
        statement: string;
        line_number: number;
        is_external: boolean;
      }>;
      if (
        canUseFastPath &&
        !changed.has(file) &&
        indexedFileSet!.has(file) &&
        !unstagedModified!.has(file)
      ) {
        dependencies = repoDepsByFile!.get(file) ?? [];
      } else {
        const content = await Bun.file(resolve(snapshotRoot, file)).text();
        const existing = repo?.getFileByPath(file);
        const reusable =
          !changed.has(file) &&
          !interpretationChanged &&
          repo?.getMeta("sync_state") === "complete" &&
          repo.getMeta("parser_revision") === PARSER_FINGERPRINT &&
          existing?.content_hash === computeContentHash(content);
        dependencies = reusable
          ? repo!.getDependenciesByFileId(existing!.id)
          : await (async () => {
              const parsed = await parser.parseFile(
                resolve(snapshotRoot, file),
                content,
              );
              if (
                parsed.status === "unsupported" ||
                parsed.status === "degraded"
              ) {
                throw new Error(
                  `Cannot reliably parse staged file '${file}': ${parsed.status}.`,
                );
              }
              return parsed.dependencies;
            })();
      }
      for (const dependency of dependencies) {
        stagedDependencies.push({
          source_file: file,
          source_domain: sourceDomain,
          target: dependency.target,
          statement: dependency.statement,
          line_number: dependency.line_number,
          is_external: dependency.is_external,
        });
        const isRelevantFile = changed.has(file) || interpretationChanged;
        const resolution = evaluator
          .getResolver()
          .resolveImport(dependency.target, file, dependency.statement);
        stagedResolutions.set(
          `${file}\0${dependency.line_number}\0${dependency.target}\0${dependency.statement}`,
          resolution,
        );
        const needsViolationCheck =
          isRelevantFile ||
          !isAccountedResolutionStatus(resolution.status) ||
          resolution.coverage === "conditional";
        const found = needsViolationCheck
          ? evaluator
              .checkProposedChanges(
                file,
                [dependency.target],
                config,
                [dependency.statement],
                [resolution],
              )
              .map((violation) => ({
                ...violation,
                line: dependency.line_number,
              }))
          : [];
        if (
          found.length === 0 &&
          (!isAccountedResolutionStatus(resolution.status) ||
            resolution.coverage === "conditional")
        ) {
          if (isRelevantFile) {
            let reportedResolution = resolution;
            if (resolution.status === "unresolved") {
              workingTreeResolver ??= new ModuleResolver(
                workspaceRoot,
                undefined,
                { batchCache: true },
              );
              const liveResolution = workingTreeResolver.resolveImport(
                dependency.target,
                file,
                dependency.statement,
              );
              if (liveResolution.status === "resolved") {
                reportedResolution = {
                  ...resolution,
                  reason: "unstaged_target",
                };
              }
            }
            resolutionIssues.push(reportedResolution);
          } else {
            backgroundResolutionIssuesCount++;
          }
        }
        if (isRelevantFile) violations.push(...found);
      }
    }
    const staged = new Set([...files, ...deleted]);
    violations.push(
      ...evaluator.detectCircularDependencies(
        config,
        stagedDependencies,
        interpretationChanged ? new Set(sourceFiles) : staged,
        stagedResolutions,
      ),
    );
    return {
      files: Array.from(staged),
      violations,
      resolution_issues: resolutionIssues,
      background_resolution_issues_count: backgroundResolutionIssuesCount,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function auditWorkingTreeFiles(
  evaluator: BoundaryEvaluator,
  config: ValidatedSeptumConfig,
  workspaceRoot: string,
  repo?: SeptumRepository,
): Promise<{
  files: string[];
  violations: BoundaryViolation[];
  warnings: BoundaryViolation[];
  resolution_issues: ImportResolution[];
}> {
  const gitRoot = (
    await execGitText(workspaceRoot, ["rev-parse", "--show-toplevel"])
  ).trim();
  const rawPrefix = relative(gitRoot, workspaceRoot).replace(/\\/g, "/");
  const prefix = rawPrefix === "." ? "" : rawPrefix;
  const inside = (file: string) =>
    !prefix || file === prefix || file.startsWith(prefix + "/");
  const toWorkspaceRel = (gitRel: string) =>
    (prefix ? relative(prefix, gitRel) : gitRel).replace(/\\/g, "/");

  const runGitNullPaths = async (args: string[]) =>
    (
      await execGitText(gitRoot, args, {
        timeout: 5000,
        maxBuffer: 10 * 1024 * 1024,
      })
    )
      .split("\0")
      .filter(Boolean)
      .map((f) => f.replace(/\\/g, "/"))
      .filter(inside)
      .map(toWorkspaceRel);

  const hasHead = await execGitText(
    gitRoot,
    ["rev-parse", "--verify", "HEAD"],
    { timeout: 5000 },
  )
    .then(() => true)
    .catch(() => false);

  const [
    trackedChanged,
    unstagedModified,
    trackedDeleted,
    unstagedDeleted,
    untracked,
  ] = await Promise.all([
    hasHead
      ? runGitNullPaths([
          "diff",
          "--name-only",
          "--no-renames",
          "--diff-filter=ACMR",
          "-z",
          "HEAD",
        ])
      : runGitNullPaths([
          "diff",
          "--cached",
          "--name-only",
          "--no-renames",
          "--diff-filter=ACMR",
          "-z",
        ]),
    runGitNullPaths([
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=ACMR",
      "-z",
    ]),
    hasHead
      ? runGitNullPaths([
          "diff",
          "--name-only",
          "--no-renames",
          "--diff-filter=D",
          "-z",
          "HEAD",
        ])
      : runGitNullPaths([
          "diff",
          "--cached",
          "--name-only",
          "--no-renames",
          "--diff-filter=D",
          "-z",
        ]),
    runGitNullPaths([
      "diff",
      "--name-only",
      "--no-renames",
      "--diff-filter=D",
      "-z",
    ]),
    runGitNullPaths(["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);

  const deletedFiles = Array.from(
    new Set([...trackedDeleted, ...unstagedDeleted]),
  ).filter((file) => !existsSync(resolve(workspaceRoot, file)));
  const deletedSet = new Set(deletedFiles);

  const changedFiles = Array.from(
    new Set([
      ...trackedChanged,
      ...unstagedModified,
      ...untracked,
      ...deletedFiles,
    ]),
  ).sort();
  if (changedFiles.length === 0) {
    return { files: [], violations: [], warnings: [], resolution_issues: [] };
  }

  const sourceFiles = changedFiles.filter((file) => {
    const abs = resolve(workspaceRoot, file);
    return ASTParserEngine.isSourceFile(file) && existsSync(abs);
  });
  if (sourceFiles.length === 0) {
    return {
      files: changedFiles,
      violations: [],
      warnings: [],
      resolution_issues: [],
    };
  }

  const parser = new ASTParserEngine();
  const diskEvaluator = evaluator.withResolver(
    new ModuleResolver(workspaceRoot, repo, { batchCache: true }),
  );
  const violations: BoundaryViolation[] = [];
  const warnings: BoundaryViolation[] = [];
  const resolutionIssues: ImportResolution[] = [];
  const workingDeps: ReturnType<
    SeptumRepository["getAllDependenciesWithDomains"]
  > = [];
  const resolutionsMap = new Map<string, ImportResolution>();
  const changedSet = new Set(sourceFiles);

  for (const file of sourceFiles) {
    const sourceDomain = diskEvaluator.resolveSourceDomain(file, config);
    if (!sourceDomain) continue;
    const abs = resolve(workspaceRoot, file);
    assertPathContained(abs, workspaceRoot, "Working tree source");
    const content = readSourceFile(abs);
    const parsed = await parser.parseFile(abs, content);
    if (parsed.status === "unsupported" || parsed.status === "degraded") {
      throw new Error(
        `Cannot reliably parse modified file '${file}': ${parsed.status}.`,
      );
    }

    for (const dep of parsed.dependencies) {
      workingDeps.push({
        source_file: file,
        source_domain: sourceDomain,
        target: dep.target,
        statement: dep.statement,
        line_number: dep.line_number,
        is_external: dep.is_external,
      });
      const resolution = diskEvaluator
        .getResolver()
        .resolveImport(dep.target, file, dep.statement);
      resolutionsMap.set(
        `${file}\0${dep.line_number}\0${dep.target}\0${dep.statement}`,
        resolution,
      );

      const evaluated = diskEvaluator.evaluateDependencyRuleWithWarning({
        sourceFile: file,
        sourceDomain,
        line: dep.line_number,
        target: dep.target,
        statement: dep.statement,
        config,
        mode: "audit",
        resolution,
      });
      if (evaluated.violation) violations.push(evaluated.violation);
      if (evaluated.warning) warnings.push(evaluated.warning);

      if (
        !evaluated.violation &&
        (!isAccountedResolutionStatus(resolution.status) ||
          resolution.coverage === "conditional")
      ) {
        resolutionIssues.push(resolution);
      }
    }
  }

  const fileExistsCache = new Map<string, boolean>();
  const sourceFileExists = (relPath: string): boolean => {
    let exists = fileExistsCache.get(relPath);
    if (exists === undefined) {
      exists = existsSync(resolve(workspaceRoot, relPath));
      fileExistsCache.set(relPath, exists);
    }
    return exists;
  };
  const existingDeps = (repo?.getAllDependenciesWithDomains() ?? []).filter(
    (d) =>
      !changedSet.has(d.source_file) &&
      !deletedSet.has(d.source_file) &&
      sourceFileExists(d.source_file),
  );
  violations.push(
    ...diskEvaluator.detectCircularDependencies(
      config,
      [...existingDeps, ...workingDeps],
      changedSet,
      resolutionsMap,
    ),
  );

  return {
    files: changedFiles,
    violations,
    warnings,
    resolution_issues: resolutionIssues,
  };
}
