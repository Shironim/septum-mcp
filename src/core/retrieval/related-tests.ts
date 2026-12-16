import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { SeptumRepository } from "../database/repository.ts";
import { isIgnoredDirectory } from "../resources/ignore.ts";

const CANDIDATE_FILE_EXT_RE = /\.(ts|tsx|js|jsx|php|py|go)$/i;
const MAX_CANDIDATE_FILES = 5;
const MAX_CANDIDATE_DEPTH = 4;
const MAX_TEST_SCAN_DEPTH = 6;
const MAX_TEST_FILES = 500;
const MAX_RELATED_TESTS = 15;
const MAX_TEST_FILE_BYTES = 512 * 1024;

export async function findCandidateFiles(
  root: string,
  term: string,
): Promise<string[]> {
  const matched: string[] = [];
  const lowerTerm = term.toLowerCase().replace(/_/g, "");
  const searchDirs = ["src", "app", "lib"]
    .map((d) => join(root, d))
    .filter((d) => existsSync(d));

  async function scan(dir: string, depth: number = 0): Promise<void> {
    if (depth > MAX_CANDIDATE_DEPTH || matched.length >= MAX_CANDIDATE_FILES)
      return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (matched.length >= MAX_CANDIDATE_FILES) return;
      if (isIgnoredDirectory(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await scan(full, depth + 1);
      } else if (e.isFile() && CANDIDATE_FILE_EXT_RE.test(e.name)) {
        const lowerName = e.name.toLowerCase().replace(/[-_.]/g, "");
        if (
          lowerName.includes(lowerTerm) ||
          lowerTerm.includes(lowerName.replace(/\.[^.]+$/, ""))
        ) {
          matched.push(full);
          if (matched.length >= MAX_CANDIDATE_FILES) return;
        }
      }
    }
  }

  for (const sDir of searchDirs) {
    await scan(sDir);
    if (matched.length >= MAX_CANDIDATE_FILES) break;
  }

  return matched;
}

export async function findRelatedTests(
  root: string | undefined,
  symbol: string,
  targetFiles: string[],
  repo: SeptumRepository,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  if (!root || !existsSync(root)) return [];
  const rawContainer =
    symbol
      .split(/::|@|\./)[0]
      ?.split(/[\\/]/)
      .pop()
      ?.trim() ?? "";
  const rawMethod = symbol.includes("::")
    ? symbol.split("::").pop()?.trim()
    : undefined;
  if (!rawContainer || rawContainer.length < 3) return [];

  const routeUris: string[] = [];
  if (
    targetFiles.length > 0 &&
    typeof repo.getAllVerticalSlices === "function"
  ) {
    const fileSet = new Set(targetFiles);
    for (const s of repo.getAllVerticalSlices()) {
      if (
        s.controller_file &&
        fileSet.has(s.controller_file) &&
        s.route_uri.startsWith("/")
      ) {
        routeUris.push(s.route_uri);
      }
    }
  }

  const escapedContainer = rawContainer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const containerRegex = new RegExp(`\\b${escapedContainer}\\b`);
  const methodRegex =
    rawMethod && rawMethod.length >= 3
      ? new RegExp(
          `\\b${rawMethod.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`,
        )
      : null;
  const isTestFile = (name: string, rel: string) =>
    /(?:^|\/)(?:tests?|__tests__)\//.test(rel) ||
    /(?:\.test\.|\.spec\.|_test\.go$|Test\.php$)/i.test(name);

  const testFiles: string[] = [];
  const scan = async (dir: string, depth = 0): Promise<void> => {
    signal?.throwIfAborted();
    if (depth > MAX_TEST_SCAN_DEPTH || testFiles.length >= MAX_TEST_FILES)
      return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      signal?.throwIfAborted();
      if (testFiles.length >= MAX_TEST_FILES) break;
      if (isIgnoredDirectory(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        await scan(full, depth + 1);
      } else if (e.isFile()) {
        const rel = relative(root, full).replace(/\\/g, "/");
        if (isTestFile(e.name, rel)) testFiles.push(full);
      }
    }
  };

  await scan(root);
  const related: string[] = [];
  for (const full of testFiles) {
    signal?.throwIfAborted();
    if (related.length >= MAX_RELATED_TESTS) break;
    try {
      if ((await stat(full)).size > MAX_TEST_FILE_BYTES) continue;
      const content = await readFile(full, "utf-8");
      const matchesSymbol =
        containerRegex.test(content) &&
        (!methodRegex || methodRegex.test(content));
      const matchesRoute = routeUris.some((uri) => content.includes(uri));
      if (matchesSymbol || matchesRoute) {
        related.push(relative(root, full).replace(/\\/g, "/"));
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      // Ignore unreadable test files
    }
  }
  return related.sort();
}
