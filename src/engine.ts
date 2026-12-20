import "./languages/registry.ts";
import type { IngestionMetrics } from "./core/ingestion/pipeline.ts";
import type { SymbolReference } from "./types/index.ts";
import {
  BoundaryToolSchema,
  MapToolSchema,
  SliceToolSchema,
  SymbolToolSchema,
  type CheckBoundaryArgs,
  type LocateSymbolArgs,
  type MapToolArgs,
  type RegisterDomainArgs,
  type SymbolToolArgs,
  type TraceVerticalSliceArgs,
} from "./mcp/schemas.ts";
import { handleMapTool } from "./mcp/tools/map.ts";
import { handleSliceTool } from "./mcp/tools/slice.ts";
import { handleSymbolTool } from "./mcp/tools/symbol.ts";
import { resolveToolAccessMode } from "./mcp/tool-catalog.ts";
import { runWorkspaceBoundary } from "./mcp/workspace-boundary.ts";
import {
  isWorkspaceInitialized,
  resolveServerWorkspace,
  WorkspaceManager,
} from "./mcp/workspace-manager.ts";

export interface CreateSeptumEngineOptions {
  workspacePath: string;
  watch?: boolean;
  deferDiscovery?: boolean;
}

export interface EngineSyncOptions {
  verifyContent?: boolean;
  rebuild?: boolean;
  pruneEmpty?: boolean;
  signal?: AbortSignal;
}

export interface EngineSyncResult {
  schema: string;
  status: "synced";
  workspace_root: string;
  workspace_revision: number;
  index_status: {
    sync_state: string;
    sync_needed: boolean;
    workspace_revision: number;
  };
  ingestion_metrics: IngestionMetrics;
}

export interface EngineReadSliceOptions {
  symbol_ref?: SymbolReference;
  file_path?: string;
  start_line?: number;
  end_line?: number;
  source_line_limit?: number;
  expected_content_hash?: string;
  signal?: AbortSignal;
}

export interface SeptumEngine {
  readonly workspaceRoot: string;
  getRevision(signal?: AbortSignal): Promise<number>;
  sync(options?: EngineSyncOptions): Promise<EngineSyncResult>;
  map(
    args?: Omit<Partial<MapToolArgs>, "workspace_path" | "format"> & {
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  classifyFolder(args: {
    path: string;
    label?: string;
    note?: string;
    remove?: boolean;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  registerDomain(
    args: Omit<RegisterDomainArgs, "workspace_path"> & { signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  locateSymbol(
    args: Omit<Partial<LocateSymbolArgs>, "workspace_path" | "format"> & {
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  symbolContext(
    args: Omit<
      Partial<SymbolToolArgs>,
      "action" | "workspace_path" | "format"
    > & { signal?: AbortSignal },
  ): Promise<Record<string, unknown>>;
  symbolImpact(args: {
    symbol?: string;
    query?: string;
    domain?: string;
    file_path?: string;
    symbol_ref?: SymbolReference;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>>;
  readSlice(args: EngineReadSliceOptions): Promise<Record<string, unknown>>;
  slice(
    args: Omit<Partial<TraceVerticalSliceArgs>, "workspace_path" | "format"> & {
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  checkBoundary(
    args?: Omit<Partial<CheckBoundaryArgs>, "workspace_path" | "format"> & {
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function unwrapToolPayload(response: {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: unknown;
}): Record<string, unknown> {
  if (
    response.structuredContent &&
    typeof response.structuredContent === "object" &&
    !Array.isArray(response.structuredContent)
  ) {
    return response.structuredContent as Record<string, unknown>;
  }
  const text = response.content?.[0]?.text;
  if (typeof text === "string") {
    return JSON.parse(text) as Record<string, unknown>;
  }
  throw new Error("Septum engine received an empty tool response.");
}

/**
 * Create an in-process programmatic Septum engine bound to a single workspace
 * without stdio transport or process-level signal/exit side effects.
 */
export function createSeptumEngine(
  options: CreateSeptumEngineOptions,
): SeptumEngine {
  const workspaceRoot = resolveServerWorkspace({
    workspacePath: options.workspacePath,
  });
  const manager = new WorkspaceManager();
  let lease = manager.acquire(workspaceRoot, {
    deferDiscovery:
      options.deferDiscovery ?? !isWorkspaceInitialized(workspaceRoot),
    watch: options.watch ?? false,
  });
  let closed = false;

  const assertOpen = () => {
    if (closed) {
      throw new Error("Septum engine has been closed.");
    }
  };

  const getContext = () => {
    if (
      manager.peek(workspaceRoot) === lease.context &&
      !manager.isStale(workspaceRoot)
    ) {
      return lease.context;
    }
    lease.release();
    lease = manager.acquire(workspaceRoot, {
      deferDiscovery:
        options.deferDiscovery ?? !isWorkspaceInitialized(workspaceRoot),
      watch: options.watch ?? false,
    });
    return lease.context;
  };

  return {
    workspaceRoot,

    async getRevision(signal?: AbortSignal): Promise<number> {
      assertOpen();
      return manager.runInWorkspace(
        getContext(),
        async (ctx) => ctx.repo.getWorkspaceRevision(),
        { signal, mode: "read" },
      );
    },

    async sync(syncOptions: EngineSyncOptions = {}): Promise<EngineSyncResult> {
      assertOpen();
      const parsed = MapToolSchema.parse({
        action: "sync",
        verify_content: syncOptions.verifyContent ?? true,
        rebuild: syncOptions.rebuild ?? false,
        prune_empty: syncOptions.pruneEmpty ?? false,
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleMapTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.root,
            syncOptions.signal,
            ctx.pipeline,
          ),
        { signal: syncOptions.signal, mode: "write" },
      );
      return unwrapToolPayload(response) as unknown as EngineSyncResult;
    },

    async map(args = {}): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = MapToolSchema.parse({
        ...rest,
        action: rest.action ?? "catalog",
        format: "json",
        workspace_path: workspaceRoot,
      });
      const isRegistration = parsed.action === "register";
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleMapTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.root,
            signal,
            ctx.pipeline,
          ),
        {
          signal,
          isDomainRegistration: isRegistration,
          mode: resolveToolAccessMode("septum_map", parsed),
        },
      );
      return unwrapToolPayload(response);
    },

    async classifyFolder(args): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, path: folderPath, ...rest } = args;
      const parsed = MapToolSchema.parse({
        ...rest,
        action: "classify",
        folder_path: folderPath,
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleMapTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.root,
            signal,
            ctx.pipeline,
          ),
        { signal, mode: resolveToolAccessMode("septum_map", parsed) },
      );
      return unwrapToolPayload(response);
    },

    async registerDomain(args): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = MapToolSchema.parse({
        ...rest,
        action: "register",
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleMapTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.root,
            signal,
            ctx.pipeline,
          ),
        {
          signal,
          isDomainRegistration: true,
          mode: resolveToolAccessMode("septum_map", parsed),
        },
      );
      return unwrapToolPayload(response);
    },

    async locateSymbol(args): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = SymbolToolSchema.parse({
        ...rest,
        action: "locate",
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleSymbolTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.pipeline,
            ctx.root,
            signal,
          ),
        { signal, mode: resolveToolAccessMode("septum_symbol", parsed) },
      );
      return unwrapToolPayload(response);
    },

    async symbolContext(args): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = SymbolToolSchema.parse({
        ...rest,
        action: "context",
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleSymbolTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.pipeline,
            ctx.root,
            signal,
          ),
        { signal, mode: resolveToolAccessMode("septum_symbol", parsed) },
      );
      return unwrapToolPayload(response);
    },

    async symbolImpact(args): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = SymbolToolSchema.parse({
        ...rest,
        action: "impact",
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleSymbolTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.pipeline,
            ctx.root,
            signal,
          ),
        { signal, mode: resolveToolAccessMode("septum_symbol", parsed) },
      );
      return unwrapToolPayload(response);
    },

    async readSlice(args): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = SymbolToolSchema.parse({
        ...rest,
        action: "read_slice",
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleSymbolTool(
            ctx.repo,
            ctx.config,
            parsed,
            ctx.pipeline,
            ctx.root,
            signal,
          ),
        { signal, mode: resolveToolAccessMode("septum_symbol", parsed) },
      );
      return unwrapToolPayload(response);
    },

    async slice(args): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = SliceToolSchema.parse({
        ...rest,
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await manager.runInWorkspace(
        getContext(),
        (ctx) =>
          handleSliceTool(ctx.repo, ctx.config, parsed, ctx.root, signal),
        { signal, mode: resolveToolAccessMode("septum_slice", parsed) },
      );
      return unwrapToolPayload(response);
    },

    async checkBoundary(args = {}): Promise<Record<string, unknown>> {
      assertOpen();
      const { signal, ...rest } = args;
      const parsed = BoundaryToolSchema.parse({
        ...rest,
        format: "json",
        workspace_path: workspaceRoot,
      });
      const response = await runWorkspaceBoundary(
        manager,
        getContext(),
        parsed,
        { signal },
      );
      return unwrapToolPayload(response);
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      lease.release();
      await manager.close();
    },
  };
}
