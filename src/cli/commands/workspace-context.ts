import { ConfigLoader, resolveDatabasePath } from "../../core/config/loader.ts";
import type { ValidatedSeptumConfig } from "../../core/config/schema.ts";
import { SeptumDatabase } from "../../core/database/client.ts";
import { SeptumRepository } from "../../core/database/repository.ts";
import { resolveWorkspaceRoot } from "../../core/resolver/path-resolver.ts";

export interface WorkspaceDbContext {
  workspaceRoot: string;
  config: ValidatedSeptumConfig;
  db: SeptumDatabase;
  repo: SeptumRepository;
}

export async function withWorkspaceDb<T>(
  options: { workspaceRoot?: string; dbPath?: string } = {},
  fn: (ctx: WorkspaceDbContext) => Promise<T> | T,
): Promise<T> {
  const workspaceRoot = resolveWorkspaceRoot(
    options.workspaceRoot || process.cwd(),
  );
  const config = ConfigLoader.load(options.dbPath, workspaceRoot);
  const resolvedDbPath = resolveDatabasePath(
    workspaceRoot,
    options.dbPath ?? config.settings.db_path,
  );
  const db = new SeptumDatabase(resolvedDbPath);
  try {
    const repo = new SeptumRepository(db.raw);
    return await fn({ workspaceRoot, config, db, repo });
  } finally {
    db.close();
  }
}
