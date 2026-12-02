#!/usr/bin/env bun
import { runCLI } from "../src/cli/index.ts";

runCLI(process.argv, {
  serve: async () => {
    const { runMCPServer } = await import("../src/mcp/server.ts");
    await runMCPServer();
  },
});
