import { relative, resolve } from "node:path";
import type { FolderLabelEntry } from "../../types/index.ts";
import type { SeptumRepository } from "../database/repository.ts";
import { assertPathContained } from "../resolver/path-resolver.ts";
import {
  FolderLabelEntrySchema,
  type ValidatedSeptumConfig,
} from "./schema.ts";

/** @public Required by tsc --declaration for exported return types. */
export interface UnclassifiedFolderSummary {
  path: string;
  file_count: number;
  label: "unclassified";
  status: "needs_confirmation";
  explanation: string;
}

/** @public Required by tsc --declaration for exported return types. */
export interface ClassifiedFolderSummary {
  path: string;
  file_count: number;
  label: string;
  note?: string;
  confirmed_at?: string;
  status: "confirmed";
}

export interface UncoveredFolderSummary {
  unclassified_folders: UnclassifiedFolderSummary[];
  classified_folders: ClassifiedFolderSummary[];
  unclassified_file_count: number;
  classified_file_count: number;
}

function normalizeFolderPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "");
}

export function summarizeUncoveredFolders(
  uncoveredFiles: readonly string[],
  folderLabels: Record<string, FolderLabelEntry> = {},
): UncoveredFolderSummary {
  const normalizedLabels = Object.entries(folderLabels)
    .map(([rawKey, entry]) => [normalizeFolderPath(rawKey), entry] as const)
    .filter(([key]) => key.length > 0 && key !== ".")
    .sort((a, b) => b[0].length - a[0].length || a[0].localeCompare(b[0]));

  const unclassifiedCounts = new Map<string, number>();
  const classifiedCounts = new Map<
    string,
    { entry: FolderLabelEntry; count: number }
  >();
  let unclassifiedFileCount = 0;
  let classifiedFileCount = 0;

  for (const rawFile of uncoveredFiles) {
    const rel = rawFile.replace(/\\/g, "/").replace(/^\.\//, "");
    const matched = normalizedLabels.find(
      ([prefix]) => rel === prefix || rel.startsWith(prefix + "/"),
    );
    if (matched) {
      const [key, entry] = matched;
      const existing = classifiedCounts.get(key);
      if (existing) {
        existing.count++;
      } else {
        classifiedCounts.set(key, { entry, count: 1 });
      }
      classifiedFileCount++;
      continue;
    }

    const slash = rel.indexOf("/");
    const topFolder = slash > 0 ? rel.slice(0, slash) : "(workspace root)";
    unclassifiedCounts.set(
      topFolder,
      (unclassifiedCounts.get(topFolder) ?? 0) + 1,
    );
    unclassifiedFileCount++;
  }

  const unclassified_folders: UnclassifiedFolderSummary[] = [
    ...unclassifiedCounts.entries(),
  ]
    .map(([path, file_count]) => ({
      path,
      file_count,
      label: "unclassified" as const,
      status: "needs_confirmation" as const,
      explanation: `Contains ${file_count} source file(s) outside registered domains. Purpose is not confirmed; register as a domain or classify with a label (e.g. 'tooling', 'auxiliary', 'fixtures', 'non_domain', 'ignored').`,
    }))
    .sort(
      (a, b) => b.file_count - a.file_count || a.path.localeCompare(b.path),
    );

  const classified_folders: ClassifiedFolderSummary[] = [
    ...classifiedCounts.entries(),
  ]
    .map(([path, { entry, count }]) => ({
      path,
      file_count: count,
      label: entry.label,
      ...(entry.note ? { note: entry.note } : {}),
      ...(entry.confirmed_at ? { confirmed_at: entry.confirmed_at } : {}),
      status: "confirmed" as const,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    unclassified_folders,
    classified_folders,
    unclassified_file_count: unclassifiedFileCount,
    classified_file_count: classifiedFileCount,
  };
}

export interface ClassifyFolderInput {
  path?: string;
  label?: string;
  note?: string;
  remove?: boolean;
}

export interface ClassifyFolderResult {
  status: "classified" | "removed";
  path: string;
  label?: string;
  note?: string;
  confirmed_at?: string;
  folder_labels: Record<string, FolderLabelEntry>;
  workspace_revision: number;
}

export function classifyWorkspaceFolder(
  repo: SeptumRepository,
  config: ValidatedSeptumConfig,
  input: ClassifyFolderInput,
  workspaceRoot: string,
): ClassifyFolderResult {
  const rawPath = input.path?.trim();
  if (!rawPath) {
    throw new Error("Missing required folder path for classification.");
  }

  assertPathContained(rawPath, workspaceRoot, "Folder path");
  const absTarget = resolve(workspaceRoot, rawPath);
  const relPath = normalizeFolderPath(relative(workspaceRoot, absTarget));
  if (
    !relPath ||
    relPath === "." ||
    relPath === ".." ||
    relPath.startsWith("../")
  ) {
    throw new Error(
      "Folder path must refer to a subdirectory inside the workspace.",
    );
  }

  let validatedEntry: FolderLabelEntry | undefined;
  if (!input.remove) {
    validatedEntry = FolderLabelEntrySchema.parse({
      label: input.label,
      ...(input.note !== undefined && input.note.trim() !== ""
        ? { note: input.note }
        : {}),
      confirmed_at: new Date().toISOString(),
    });
  }

  let nextLabels: Record<string, FolderLabelEntry> = {};
  const workspaceRevision = repo.runInTransaction(() => {
    const storedRaw = repo.getMeta("settings_json");
    const storedSettings = storedRaw
      ? (JSON.parse(storedRaw) as Record<string, unknown>)
      : {};
    const currentSettings = {
      ...config.settings,
      ...storedSettings,
    };
    const existingLabels =
      currentSettings.folder_labels &&
      typeof currentSettings.folder_labels === "object"
        ? {
            ...(currentSettings.folder_labels as Record<
              string,
              FolderLabelEntry
            >),
          }
        : {};

    if (input.remove) {
      delete existingLabels[relPath];
    } else if (validatedEntry) {
      existingLabels[relPath] = validatedEntry;
    }

    nextLabels = existingLabels;
    const updatedSettings = {
      ...currentSettings,
      folder_labels: existingLabels,
    };

    config.settings.folder_labels = existingLabels;
    repo.setMeta("settings_json", JSON.stringify(updatedSettings));
    return repo.bumpWorkspaceRevision();
  }, true);

  return {
    status: input.remove ? "removed" : "classified",
    path: relPath,
    ...(validatedEntry
      ? {
          label: validatedEntry.label,
          ...(validatedEntry.note ? { note: validatedEntry.note } : {}),
          confirmed_at: validatedEntry.confirmed_at,
        }
      : {}),
    folder_labels: nextLabels,
    workspace_revision: workspaceRevision,
  };
}
