import { runWorkspaceBoundary } from "./workspace-boundary.ts";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { buildUnindexedCatalog } from "./tools/map.ts";
import {
  WorkspaceManager,
  resolveServerWorkspace,
  isWorkspaceInitialized,
  type WorkspaceLease,
} from "./workspace-manager.ts";
import { RESOURCE_LIMITS } from "../core/resources/limits.ts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  RootsListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  getSeptumPrompt,
  listSeptumPrompts,
  listSeptumResources,
  listSeptumResourceTemplates,
  readSeptumResource,
} from "./resources-and-prompts.ts";
import {
  SeptumTelemetry,
  type ToolCallStage,
  type ToolResponse,
} from "../core/telemetry/telemetry.ts";
import { SeptumError } from "../core/errors.ts";
import { isPathContained } from "../core/resolver/path-resolver.ts";
import {
  TOOL_CATALOG,
  parseToolRequest,
  resolveToolAccessMode,
} from "./tool-catalog.ts";
import {
  SEPTUM_VERSION,
  checkRuntimeVersion,
} from "../core/runtime/version-check.ts";

export interface SeptumMcpSessionOptions {
  daemonSession?: boolean;
  sessionId?: string;
  clientCwd?: string;
  initialRoot?: string;
  allowedRoot?: string;
}

function explicitWorkspaceAlias(record: Record<string, unknown>): unknown {
  return (
    record.workspace_path ??
    record.workspacePath ??
    record.workspace ??
    record.project_root ??
    record.projectRoot
  );
}

function extractSourceBytes(
  tool: string,
  args: unknown,
  response: ToolResponse,
  workspaceRoot: string | undefined,
): number | undefined {
  if (response.isError || !workspaceRoot) return undefined;
  if (tool !== "septum_slice" && tool !== "septum_symbol") return undefined;
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  const rawPath =
    record.file_path ??
    record.filePath ??
    record.entry_file ??
    record.entryFile ??
    record.target_path ??
    record.targetPath;
  if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
  try {
    const absPath = isAbsolute(rawPath.trim())
      ? rawPath.trim()
      : resolve(workspaceRoot, rawPath.trim());
    const st = statSync(absPath);
    return st.isFile() && st.size > 0 ? st.size : undefined;
  } catch {
    return undefined;
  }
}

export function extractPathHint(args: unknown): string | undefined {
  if (!args) return undefined;

  if (typeof args === "string") {
    const trimmed = args.trim();
    if (trimmed.length > 0) return trimmed;
    return undefined;
  }

  if (Array.isArray(args)) {
    if (typeof args[0] === "string" && args[0].trim()) {
      return args[0].trim();
    }
    return undefined;
  }

  if (typeof args === "object" && args !== null) {
    const record = args as Record<string, any>;

    const explicitWorkspace =
      explicitWorkspaceAlias(record) ?? record.target_path ?? record.targetPath;
    if (typeof explicitWorkspace === "string" && explicitWorkspace.trim()) {
      return explicitWorkspace.trim();
    }

    const filePath =
      record.file_path ??
      record.filePath ??
      record.from_file ??
      record.fromFile ??
      record.source_file ??
      record.sourceFile ??
      record.entry_file ??
      record.entryFile;
    if (typeof filePath === "string" && filePath.trim()) {
      return filePath.trim();
    }

    const filePaths =
      record.file_paths ?? record.filePaths ?? record.files ?? record.paths;
    if (
      Array.isArray(filePaths) &&
      typeof filePaths[0] === "string" &&
      filePaths[0].trim()
    ) {
      return filePaths[0].trim();
    }
    if (typeof filePaths === "string" && filePaths.trim()) {
      return filePaths.trim();
    }

    if (
      !record.domain &&
      !record.name &&
      !record.domain_name &&
      !record.domainName &&
      typeof record.root === "string" &&
      record.root.trim()
    ) {
      return record.root.trim();
    }
  }

  return undefined;
}

export const SEPTUM_SERVER_INSTRUCTIONS = `# Septum MCP — Static Architecture, Boundaries & Navigation
Static AST, import-graph, domain-boundary, and entrypoint analysis across TypeScript/JS, Go, PHP, Python, Rust, Ruby, Java, and C# (5 tools: septum_map, septum_symbol, septum_slice, septum_boundary, septum_app). Read-only on source files.

## Recommended Workflow (Map -> Symbol -> Slice -> Boundary)
1. **Map (\`septum_map\`)**: Start with \`action: "catalog"\` (\`verbosity: "compact"\`, \`dependency_granularity: "summary"|"file"\`, \`include_analysis: true\` for SCC cycles/hubs) to inspect domain topology, edges, entrypoints, and health. Use \`action: "audit_architecture"\` (optional \`include_risk_signals: true\`) for cross-module boundaries, intra-domain \`layer_policy\`, Go/TS DIP compliance, cohesion/stability/blast-radius, and a phased refactoring roadmap. Use \`register\`, \`sync\`, or \`classify\` for domain/index lifecycle.
2. **Symbol (\`septum_symbol\`)**: Use \`action: "locate"\` to find coordinates/\`symbol_ref\`, \`action: "context"\` (\`context_mode: "deep"\` for TS references within \`max_bytes\`, \`target_mode: "summary"\` to fit hop=1 callees on page 1, \`continuation\` to paginate; or \`context_mode: "source"\` for bounded source), \`action: "read_slice"\` for hash-verified slices (\`STALE_SOURCE\` guard), and \`action: "impact"\` before changing public contracts.
3. **Slice & UI (\`septum_slice\`, \`septum_app\`)**: Call \`septum_slice(query: "<route|handler>")\` for cataloged execution chains (updates the Slice UI view); call \`septum_app\` to open \`ui://septum/app.html\`.
4. **Boundary (\`septum_boundary\`)**: Call \`scope: "file"\` with \`proposed_imports\` before writing imports, or \`scope: "staged" | "working_tree" | "domain" | "all"\` (\`snapshot: "save"|"diff"|"clear"\`, optional \`enforcement: "strict"|"warn"\`).

## Boundaries & Evidence Discipline
- **Workspace & Format**: Pass \`workspace_path\` in multi-root sessions. Analysis tools default to token-efficient \`format: "text"\`; pass \`format: "json"\` only when structured JSON is required.
- **Evidence Limits**: Check freshness, diagnostics, and omissions. \`unknown\` is not approval; static imports and caller hints are incomplete without runtime/project checks.
- **Resources & Prompts**: Snapshots at \`septum://domains\`, \`septum://health\`, \`septum://boundaries\`, \`septum://apps\`, \`ui://septum/app.html\`, and \`septum://domain/{name}\` (\`?workspace=<path>\`); playbooks at prompts \`open-apps\`, \`audit-coupling\`, \`check-staged\`, \`plan-refactor\`, and \`trace-feature\`.`;

export function createMcpServer(
  manager: WorkspaceManager,
  sessionOptions: SeptumMcpSessionOptions = {},
): Server {
  const isDaemonSession = Boolean(sessionOptions.daemonSession);
  let sessionClientRoots: string[] = [];
  const sessionInitialRoot = sessionOptions.initialRoot ?? manager.initialRoot;
  let sessionLastRoot = sessionInitialRoot ?? manager.lastRoot;
  const sessionAllowedRoot = sessionOptions.allowedRoot;
  const sessionClientCwd = sessionOptions.clientCwd;

  const getClientRoots = () =>
    isDaemonSession ? [...sessionClientRoots] : manager.clientRoots;
  const getPrimaryClientRoot = () => {
    if (!isDaemonSession) return manager.primaryClientRoot;
    if (sessionClientRoots.length === 0) return undefined;
    return (
      sessionClientRoots.find(isWorkspaceInitialized) ?? sessionClientRoots[0]
    );
  };

  const server = new Server(
    {
      name: "septum-mcp-server",
      version: SEPTUM_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions: SEPTUM_SERVER_INSTRUCTIONS,
    },
  );

  let pendingRootsSync: Promise<void> | null = null;
  const refreshClientRoots = (): Promise<void> => {
    if (!server.getClientCapabilities()?.roots) {
      return Promise.resolve();
    }
    const sync = (async () => {
      try {
        const result = await server.listRoots(undefined, { timeout: 2000 });
        if (isDaemonSession) {
          const { normalizeClientRoots } =
            await import("./workspace-manager.ts");
          sessionClientRoots = normalizeClientRoots(result.roots ?? []);
        } else {
          manager.setClientRoots(result.roots ?? []);
        }
      } catch {
        // Ignore transient or unsupported roots/list errors; fall back to explicit/initial workspace resolution.
      }
    })();
    pendingRootsSync = sync;
    void sync.finally(() => {
      if (pendingRootsSync === sync) pendingRootsSync = null;
    });
    return sync;
  };

  server.oninitialized = () => {
    void refreshClientRoots();
  };
  server.setNotificationHandler(
    RootsListChangedNotificationSchema,
    async () => {
      await refreshClientRoots();
    },
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () =>
    listSeptumResources(),
  );
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () =>
    listSeptumResourceTemplates(),
  );
  server.setRequestHandler(
    ReadResourceRequestSchema,
    async (request, extra) => {
      const traceId = randomBytes(16).toString("hex");
      const startTime = performance.now();
      const uri = request.params.uri;
      if (pendingRootsSync) await pendingRootsSync;
      return SeptumTelemetry.withTrace(
        traceId,
        async () => {
          try {
            const result = await readSeptumResource(
              manager,
              uri,
              extra.signal,
              {
                clientRoots: getClientRoots(),
                primaryClientRoot: getPrimaryClientRoot(),
                initialRoot: sessionInitialRoot,
                lastRoot: sessionLastRoot,
                clientCwd: sessionClientCwd,
                allowedRoot: sessionAllowedRoot,
              },
            );
            SeptumTelemetry.recordSystemEvent({
              level: "INFO",
              component: "resource",
              event: "resource_read_completed",
              fields: {
                uri: uri.slice(0, 128),
                duration_ms: Math.round(performance.now() - startTime),
              },
              workspaceRoot:
                getPrimaryClientRoot() ?? sessionInitialRoot ?? null,
              emitStderr: false,
            });
            return result;
          } catch (error) {
            SeptumTelemetry.recordSystemEvent({
              level: "ERROR",
              component: "resource",
              event: "resource_read_failed",
              fields: {
                uri: uri.slice(0, 128),
                duration_ms: Math.round(performance.now() - startTime),
                message: (error instanceof Error
                  ? error.message
                  : String(error)
                ).slice(0, 256),
              },
              workspaceRoot:
                getPrimaryClientRoot() ?? sessionInitialRoot ?? null,
              emitStderr: false,
            });
            throw error;
          }
        },
        getPrimaryClientRoot() ?? sessionInitialRoot,
      );
    },
  );
  server.setRequestHandler(ListPromptsRequestSchema, async () =>
    listSeptumPrompts(),
  );
  server.setRequestHandler(GetPromptRequestSchema, async (request) =>
    getSeptumPrompt(request.params.name, request.params.arguments),
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_CATALOG.map(({ name, description, inputSchema, _meta }) => ({
      name,
      description,
      inputSchema,
      _meta,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const startTime = performance.now();
    const deadline = AbortSignal.timeout(RESOURCE_LIMITS.requestTimeoutMs);
    const signal = AbortSignal.any([extra.signal, deadline]);
    const rawArgs =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : undefined;
    const rawTraceId =
      typeof rawArgs?.trace_id === "string" ? rawArgs.trace_id.trim() : "";
    const traceId = /^[A-Za-z0-9_.:-]{1,64}$/.test(rawTraceId)
      ? rawTraceId
      : randomBytes(16).toString("hex");
    const toolArgs =
      rawArgs && "trace_id" in rawArgs
        ? Object.fromEntries(
            Object.entries(rawArgs).filter(([k]) => k !== "trace_id"),
          )
        : args;
    if (pendingRootsSync) await pendingRootsSync;
    let stage: ToolCallStage = "validation";
    let root: string | undefined;
    let action: string | undefined;
    const toolSpec = TOOL_CATALOG.find((entry) => entry.name === name);
    const tool = toolSpec ? name : "unknown";
    const hasUiResource = Boolean(
      (toolSpec?._meta?.ui as { resourceUri?: string } | undefined)
        ?.resourceUri,
    );
    const wantsStructured =
      (args &&
        typeof args === "object" &&
        (args as Record<string, unknown>).format === "json") ||
      hasUiResource;
    const finish = <T extends ToolResponse>(response: T, error?: Error): T => {
      const shapedResponse = (() => {
        if (!response || typeof response !== "object") return response;
        const record = response as Record<string, unknown>;
        if (
          !wantsStructured &&
          record.structuredContent &&
          Array.isArray(record.content) &&
          record.content.length > 0
        ) {
          const { structuredContent: _omitted, ...withoutStructured } = record;
          return withoutStructured as unknown as T;
        }
        let structured = record.structuredContent;
        if (
          wantsStructured &&
          !structured &&
          Array.isArray(record.content) &&
          typeof (record.content[0] as { text?: unknown } | undefined)?.text ===
            "string"
        ) {
          try {
            const parsed = JSON.parse(
              (record.content[0] as { text: string }).text,
            );
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed)
            ) {
              structured = parsed;
            }
          } catch {
            // Non-JSON text content; leave structuredContent unset
          }
        }
        if (wantsStructured && structured && typeof structured === "object") {
          const structuredRecord = structured as Record<string, unknown>;
          const withRoot =
            root &&
            !("workspace_root" in structuredRecord) &&
            structuredRecord.code !== "BUDGET_RESPONSE_TOO_LARGE"
              ? { workspace_root: root, ...structuredRecord }
              : structured;
          if (withRoot !== record.structuredContent) {
            return {
              ...record,
              structuredContent: withRoot,
            } as unknown as T;
          }
        }
        return response;
      })();
      const code = error instanceof SeptumError ? error.code : undefined;
      const effectiveRoot =
        root ?? getPrimaryClientRoot() ?? sessionInitialRoot ?? null;
      const sourceBytes = extractSourceBytes(
        tool,
        args,
        response,
        effectiveRoot ?? undefined,
      );
      SeptumTelemetry.recordToolResponse(
        {
          trace_id: traceId,
          stage: extra.signal.aborted
            ? "cancelled"
            : deadline.aborted
              ? "timeout"
              : stage,
          tool,
          action,
          duration_ms: Math.round(performance.now() - startTime),
          input: root ? (args ?? {}) : {},
          ...(sourceBytes !== undefined
            ? { metrics: { source_bytes: sourceBytes } }
            : {}),
          error: error
            ? {
                code,
                message: root ? error.message : "Tool execution failed.",
                stack: root ? error.stack : undefined,
              }
            : undefined,
        },
        shapedResponse,
        effectiveRoot,
        root !== undefined,
      );
      return shapedResponse;
    };

    const progressToken = request.params._meta?.progressToken;
    const reportProgress = (progress: number, message: string) => {
      if (progressToken === undefined || signal.aborted) return;
      void extra
        .sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress, message },
        })
        .catch(() => {});
    };

    return SeptumTelemetry.withTrace(
      traceId,
      async () => {
        let lease: WorkspaceLease | undefined;
        try {
          signal.throwIfAborted();
          let parsed;
          try {
            parsed = parseToolRequest(name, toolArgs);
          } catch (error) {
            throw new Error(
              `[Septum Validation Error] Invalid arguments for ${name}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          const record = parsed.args;
          action =
            parsed.name === "septum_map" || parsed.name === "septum_symbol"
              ? parsed.args.action
              : parsed.name === "septum_boundary"
                ? parsed.args.scope
                : undefined;
          stage = "workspace";
          const rawWorkspace =
            args && typeof args === "object"
              ? explicitWorkspaceAlias(args as Record<string, unknown>)
              : undefined;
          const workspacePath =
            record.workspace_path ??
            (typeof rawWorkspace === "string" ? rawWorkspace : undefined);
          if (
            !pendingRootsSync &&
            server.getClientCapabilities()?.roots &&
            getClientRoots().length === 0
          ) {
            await refreshClientRoots();
          }
          const knownRoots = manager.activeRoots;
          const currentClientRoots = getClientRoots();
          for (const clientRoot of currentClientRoots) {
            if (!knownRoots.includes(clientRoot)) knownRoots.push(clientRoot);
          }
          if (sessionInitialRoot && !knownRoots.includes(sessionInitialRoot)) {
            knownRoots.unshift(sessionInitialRoot);
          }
          const fallbackRoot = sessionLastRoot ?? sessionInitialRoot;
          root = resolveServerWorkspace({
            workspacePath,
            filePath: workspacePath ? undefined : extractPathHint(args),
            fallbackRoot,
            knownRoots,
            clientRoots: currentClientRoots,
            boundaryRoot: sessionAllowedRoot,
            cwd: sessionClientCwd,
          });
          if (
            sessionAllowedRoot &&
            !isPathContained(root, sessionAllowedRoot)
          ) {
            throw new Error(
              `PATH_TRAVERSAL_DENIED: Workspace '${root}' escapes configured root '${sessionAllowedRoot}'.`,
            );
          }
          sessionLastRoot = root;
          if (!isDaemonSession) {
            manager.lastRoot = root;
          }

          if (!isWorkspaceInitialized(root)) {
            if (
              parsed.name === "septum_app" ||
              (parsed.name === "septum_map" && parsed.args.action === "catalog")
            ) {
              const runtimeVersion = await checkRuntimeVersion();
              const diagnostic = buildUnindexedCatalog(root, runtimeVersion);
              return finish({
                content: [
                  {
                    type: "text",
                    text: JSON.stringify(diagnostic, null, 2),
                  },
                ],
                structuredContent: diagnostic,
                metadata: diagnostic,
                runtime_version: runtimeVersion,
              });
            }
            const isRegistration =
              name === "septum_map" &&
              "action" in record &&
              record.action === "register";
            if (!isRegistration) {
              return finish({
                isError: true,
                content: [
                  {
                    type: "text",
                    text: `[Septum MCP Error] Workspace '${root}' is not initialized. Run 'septum init' in the workspace terminal or call septum_map({ action: 'register', domain: '<name>', domain_root: '<path>' }) to register a domain.`,
                  },
                ],
              });
            }
          }

          signal.throwIfAborted();
          const isDomainRegistration =
            parsed.name === "septum_map" && parsed.args.action === "register";
          reportProgress(1, "Preparing workspace");
          lease = manager.acquire(root, {
            deferDiscovery: isDomainRegistration,
          });
          const onSync = () => reportProgress(2, "Checking index freshness");
          const onAudit = () => {
            stage = "execution";
            reportProgress(3, "Running tool");
          };
          const response =
            parsed.name === "septum_boundary" &&
            parsed.args.scope !== "staged" &&
            parsed.args.scope !== "working_tree" &&
            !parsed.args.staged
              ? await runWorkspaceBoundary(
                  manager,
                  lease.context,
                  parsed.args,
                  {
                    signal,
                    onSync,
                    onAudit,
                    onRetry: () =>
                      reportProgress(
                        4,
                        "Reconciling stale index before retrying audit",
                      ),
                  },
                )
              : await manager.runInWorkspace(
                  lease.context,
                  (prepared) => {
                    onAudit();
                    return parsed.execute(prepared, signal);
                  },
                  {
                    signal,
                    isDomainRegistration,
                    mode: resolveToolAccessMode(
                      parsed.name,
                      parsed.args as Record<string, unknown>,
                    ),
                    onSync,
                  },
                );
          return finish(response);
        } catch (error) {
          const failure =
            error instanceof Error ? error : new Error(String(error));
          return finish(
            {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: `[Septum MCP Error] ${failure.message}`,
                },
              ],
              metadata: { trace_id: traceId },
            },
            failure,
          );
        } finally {
          lease?.release();
        }
      },
      getPrimaryClientRoot() ?? sessionInitialRoot,
    );
  });

  return server;
}

export function resolveOptionalInitialWorkspace(
  options: { cwd?: string } = {},
): string | undefined {
  try {
    return resolveServerWorkspace({ initial: true, cwd: options.cwd });
  } catch {
    return undefined;
  }
}
