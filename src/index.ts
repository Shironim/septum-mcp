export * from "./types/index.ts";
export * from "./core/config/schema.ts";
export * from "./core/config/loader.ts";
export * from "./core/database/client.ts";
export * from "./core/database/repository.ts";
export * from "./core/parser/extractors/base.ts";
export * from "./core/parser/tree-sitter.ts";
export * from "./core/ingestion/pipeline.ts";
export * from "./core/boundary/evaluator.ts";
export * from "./core/resolver/call-graph-tracer.ts";
export * from "./core/resolver/vertical-slice-tracer.ts";
export * from "./mcp/server.ts";
export * from "./mcp/workspace-manager.ts";
export * from "./cli/index.ts";
export * from "./engine.ts";

import "./languages/registry.ts";
import { runCLI, type CliHandlers } from "./cli/index.ts";

export function createCliHandlers(): CliHandlers {
  return {
    serve: async () => {
      const { runMCPServer } = await import("./mcp/server.ts");
      await runMCPServer();
    },
    daemonWorker: async () => {
      const { runSeptumDaemonServer } =
        await import("./mcp/daemon/daemon-server.ts");
      await runSeptumDaemonServer();
    },
    daemonStatus: async () => {
      const { getSeptumDaemonStatus } =
        await import("./mcp/daemon/daemon-proxy.ts");
      return getSeptumDaemonStatus();
    },
    daemonStop: async () => {
      const { stopSeptumDaemon } = await import("./mcp/daemon/daemon-proxy.ts");
      return stopSeptumDaemon();
    },
  };
}

if (import.meta.main) {
  void runCLI(process.argv, createCliHandlers());
}
