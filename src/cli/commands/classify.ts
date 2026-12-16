import { classifyWorkspaceFolder } from "../../core/config/folder-classification.ts";
import { withWorkspaceDb } from "./workspace-context.ts";

export interface ClassifyCommandOptions {
  path?: string;
  label?: string;
  note?: string;
  remove?: boolean;
  json?: boolean;
  workspaceRoot?: string;
  dbPath?: string;
}

export async function handleClassifyCommand(
  options: ClassifyCommandOptions,
): Promise<void> {
  await withWorkspaceDb(
    { workspaceRoot: options.workspaceRoot, dbPath: options.dbPath },
    ({ workspaceRoot: root, config, repo }) => {
      const result = classifyWorkspaceFolder(
        repo,
        config,
        {
          path: options.path,
          label: options.label,
          note: options.note,
          remove: options.remove,
        },
        root,
      );

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      if (result.status === "removed") {
        console.log(
          `[Septum Classify] Removed confirmed label for '${result.path}' (revision ${result.workspace_revision}).`,
        );
      } else {
        const notePart = result.note ? ` (${result.note})` : "";
        console.log(
          `[Septum Classify] Confirmed folder '${result.path}' as '${result.label}'${notePart} (revision ${result.workspace_revision}).`,
        );
      }
    },
  );
}
