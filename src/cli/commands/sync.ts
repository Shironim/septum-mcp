import {
  IngestionPipeline,
  type IngestionProgressEvent,
} from "../../core/ingestion/pipeline.ts";
import { summarizeUncoveredFolders } from "../../core/config/folder-classification.ts";
import { createSyncProgressReporter } from "./sync-progress.ts";
import { withWorkspaceDb } from "./workspace-context.ts";

export interface SyncCommandOptions {
  json?: boolean;
  quiet?: boolean;
  workspaceRoot?: string;
  dbPath?: string;
  rebuild?: boolean;
  pruneEmpty?: boolean;
  onProgress?: (info: IngestionProgressEvent) => void;
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function handleSyncCommand(
  options: SyncCommandOptions = {},
): Promise<void> {
  await withWorkspaceDb(
    { workspaceRoot: options.workspaceRoot, dbPath: options.dbPath },
    async ({ workspaceRoot: root, config, repo }) => {
      const pipeline = new IngestionPipeline(repo, root);

      const reporter =
        !options.json && !options.quiet && !options.onProgress
          ? createSyncProgressReporter()
          : undefined;

      let metrics;
      try {
        metrics = await pipeline.run(config, {
          rebuild: options.rebuild,
          pruneEmpty: options.pruneEmpty,
          onProgress: options.onProgress ?? reporter?.onProgress,
        });
      } finally {
        reporter?.cleanup();
      }

      if (options.json) {
        console.log(JSON.stringify(metrics, null, 2));
      } else if (!options.quiet) {
        const sliceCount = repo.countVerticalSlices();
        console.log(
          `[Septum Sync] Ingested in ${metrics.duration_ms.toFixed(0)}ms: ` +
            `${metrics.files_updated} updated/added, ` +
            `${metrics.files_skipped} unchanged, ` +
            `${metrics.symbols_indexed} symbols, ` +
            `${metrics.dependencies_indexed} deps, ` +
            `${sliceCount} slices.`,
        );
        if (metrics.pruned_domains && metrics.pruned_domains.length > 0) {
          console.log(
            `[Septum Sync] Pruned ${metrics.pruned_domains.length} empty domain(s): ${metrics.pruned_domains.join(", ")}.`,
          );
        }
        const unsupportedFiles = parseJsonArray(
          repo.getMeta("unsupported_files"),
        );
        const skippedFiles = parseJsonArray(repo.getMeta("skipped_files"));
        const uncoveredFiles = parseJsonArray(
          repo.getMeta("uncovered_files"),
        ).filter((item): item is string => typeof item === "string");
        const uncoveredSummary = summarizeUncoveredFolders(
          uncoveredFiles,
          config.settings.folder_labels ?? {},
        );
        if (
          unsupportedFiles.length > 0 ||
          skippedFiles.length > 0 ||
          uncoveredSummary.unclassified_file_count > 0
        ) {
          const parts: string[] = [];
          if (uncoveredSummary.unclassified_file_count > 0)
            parts.push(
              `${uncoveredSummary.unclassified_file_count} unclassified`,
            );
          if (skippedFiles.length > 0)
            parts.push(`${skippedFiles.length} skipped`);
          if (unsupportedFiles.length > 0)
            parts.push(`${unsupportedFiles.length} unsupported`);
          console.log(`[Septum Sync] Coverage: partial (${parts.join(", ")}).`);
          if (uncoveredSummary.unclassified_folders.length > 0) {
            const folders = uncoveredSummary.unclassified_folders
              .map((f) => `${f.path} (${f.file_count})`)
              .join(", ");
            console.log(
              `[Septum Sync] Unclassified folders needing confirmation: ${folders}. Register as a domain or run: septum classify <path> <label>`,
            );
          }
        }
      }
    },
  );
}
