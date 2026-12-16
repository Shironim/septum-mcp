import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RESOURCE_LIMITS } from "../core/resources/limits.ts";
import {
  SEPTUM_VERSION,
  checkRuntimeVersion,
} from "../core/runtime/version-check.ts";
import { SeptumTelemetry } from "../core/telemetry/telemetry.ts";
import { runSeptumDaemonProxy } from "./daemon/daemon-proxy.ts";
import { runSeptumDaemonServer } from "./daemon/daemon-server.ts";
import {
  SEPTUM_SERVER_INSTRUCTIONS,
  createMcpServer,
  extractPathHint,
  resolveOptionalInitialWorkspace,
  type SeptumMcpSessionOptions,
} from "./mcp-session.ts";
import {
  WorkspaceManager,
  isWorkspaceInitialized,
} from "./workspace-manager.ts";

export {
  SEPTUM_SERVER_INSTRUCTIONS,
  createMcpServer,
  extractPathHint,
  resolveOptionalInitialWorkspace,
  type SeptumMcpSessionOptions,
};

export async function runLocalStdioServer(): Promise<void> {
  const initialRoot = resolveOptionalInitialWorkspace();
  if (!initialRoot) {
    console.error(
      `[Septum MCP] Started without an initial workspace. Pass workspace_path or file_path on tool calls.`,
    );
  }
  const manager = new WorkspaceManager();
  manager.initialRoot = initialRoot;
  manager.lastRoot = initialRoot;
  const server = createMcpServer(manager);
  const transport = new StdioServerTransport();
  void checkRuntimeVersion().catch(() => {});

  let stopping = false;
  let memoryTimer: ReturnType<typeof setInterval> | undefined;
  const closeResources = async () => {
    process.off("SIGINT", cleanup);
    process.off("SIGTERM", cleanup);
    process.stdin.off("end", cleanup);
    process.stdin.off("close", cleanup);
    try {
      await server.close();
    } finally {
      await manager.close();
    }
  };
  const cleanup = () => {
    if (stopping) return;
    stopping = true;
    if (memoryTimer) clearInterval(memoryTimer);
    const deadline = setTimeout(() => {
      console.error(
        "[Septum MCP] Shutdown deadline exceeded; indexing may require reconciliation.",
      );
      process.exit(1);
    }, RESOURCE_LIMITS.shutdownMs);
    void (async () => {
      try {
        await closeResources();
        clearTimeout(deadline);
        console.error("[Septum MCP] All workspace resources closed cleanly.");
        process.exit(0);
      } catch (error) {
        console.error(`[Septum MCP] Cleanup failed: ${String(error)}`);
        clearTimeout(deadline);
        process.exit(1);
      }
    })();
  };
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
  process.stdin.once("end", cleanup);
  process.stdin.once("close", cleanup);
  server.onclose = cleanup;
  try {
    await server.connect(transport);
    if (stopping) return;
    if (process.env.SEPTUM_MEMORY_DIAGNOSTICS === "1") {
      memoryTimer = setInterval(() => {
        const sample = {
          ...process.memoryUsage(),
          workspaces: manager.size,
          watches: manager.watchCount,
          pending_paths: manager.pendingPaths,
          sync_duration_ms: manager.syncDurationMs,
        };
        if (manager.lastRoot && isWorkspaceInitialized(manager.lastRoot)) {
          SeptumTelemetry.recordMemorySample(sample, manager.lastRoot);
        } else {
          console.error(
            `[Septum Memory] ${JSON.stringify({ timestamp: new Date().toISOString(), event: "memory_sample", metrics: sample })}`,
          );
        }
      }, 60_000);
      memoryTimer.unref();
    }
  } catch (error) {
    if (stopping) return;
    stopping = true;
    await closeResources();
    throw error;
  }

  if (process.stdin.isTTY) {
    console.error(
      `\x1b[36m[Septum MCP]\x1b[0m Server daemon running on stdio (PID: ${process.pid}, v${SEPTUM_VERSION}).`,
    );
    console.error(
      `\x1b[36m[Septum MCP]\x1b[0m Listening for JSON-RPC client messages. Press Ctrl+C to terminate.`,
    );
  } else {
    console.error(
      `[Septum MCP] Server started successfully on stdio transport (v${SEPTUM_VERSION}).`,
    );
  }
}

export async function runMCPServer(
  options: { noDaemon?: boolean; daemonWorker?: boolean } = {},
): Promise<void> {
  if (options.daemonWorker || process.argv.includes("--daemon-worker")) {
    await runSeptumDaemonServer();
    return;
  }

  const disableDaemon =
    Boolean(options.noDaemon) ||
    process.argv.includes("--no-daemon") ||
    process.env.SEPTUM_NO_DAEMON === "1" ||
    process.env.SEPTUM_MEMORY_DIAGNOSTICS === "1";

  if (disableDaemon) {
    await runLocalStdioServer();
    return;
  }

  const initialRoot = resolveOptionalInitialWorkspace();
  await runSeptumDaemonProxy({
    initialRoot,
    fallbackServe: () => runLocalStdioServer(),
  });
}
