import { withWorkspaceDb } from "./workspace-context.ts";

export interface UnregisterCommandOptions {
  domain?: string;
  json?: boolean;
  workspaceRoot?: string;
  dbPath?: string;
}

export async function handleUnregisterCommand(
  options: UnregisterCommandOptions,
): Promise<void> {
  const domainName = (options.domain || "").trim();
  if (!domainName) {
    throw new Error(
      "Missing domain name. Usage: septum unregister <domain> [--json]",
    );
  }

  await withWorkspaceDb(
    { workspaceRoot: options.workspaceRoot, dbPath: options.dbPath },
    ({ workspaceRoot: root, repo }) => {
      const deleted = repo.deleteDomain(domainName);
      if (!deleted.deleted) {
        throw new Error(
          `Domain '${domainName}' is not registered in SQLite SSOT.`,
        );
      }
      repo.setMeta("slices_dirty", "1");
      repo.bumpWorkspaceRevision();
      const revision = repo.getWorkspaceRevision();
      const payload = {
        status: "unregistered",
        workspace_root: root,
        domain: domainName,
        removed_files: deleted.removedFiles,
        workspace_revision: revision,
      };

      if (options.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }

      console.log(
        `[Septum Unregister] Removed domain '${domainName}' (${deleted.removedFiles} indexed file(s) removed, revision ${revision}).`,
      );
    },
  );
}
