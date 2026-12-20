import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { BoundaryEvaluator } from "../../src/core/boundary/evaluator.ts";
import { ModuleResolver } from "../../src/core/resolver/module-resolver.ts";
import { CallGraphTracer } from "../../src/core/resolver/call-graph-tracer.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { BoundaryToolSchema } from "../../src/mcp/schemas/boundary.ts";
import { handleBoundaryTool } from "../../src/mcp/tools/boundary.ts";

describe("Strict boundary overrides and route guards", () => {
  it("honors enforcement='strict' override on scope='file' and reports accurate unmapped target message", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-strict-override-"));
    try {
      mkdirSync(join(root, "lib"), { recursive: true });
      mkdirSync(join(root, "examples"), { recursive: true });
      writeFileSync(
        join(root, "lib/handle-request.js"),
        "module.exports = function handleRequest() {}\n",
      );
      writeFileSync(join(root, "examples/simple.js"), "module.exports = {}\n");

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      const config = SeptumConfigSchema.parse({
        domains: {
          app: {
            root: "lib",
            allowed_dependencies: [],
            forbidden_dependencies: [],
          },
        },
        settings: { enforcement: "warn" },
      });
      const pipeline = new IngestionPipeline(repo, root);
      await pipeline.run(config, { verifyContent: true });

      const evaluator = new BoundaryEvaluator(
        repo,
        new ModuleResolver(root, repo),
      );
      const args = BoundaryToolSchema.parse({
        scope: "file",
        file_path: "lib/handle-request.js",
        proposed_imports: ["../examples/simple.js"],
        enforcement: "strict",
        format: "json",
      });

      const res = await handleBoundaryTool(evaluator, config, args, repo, root);
      const payload = JSON.parse(res.content[0]!.text);
      expect(payload.status).toBe("rejected");
      expect(payload.enforcement_mode).toBe("strict");
      expect(payload.total_violations).toBe(1);
      expect(payload.message).toContain(
        "Proposed import targets a file outside any declared bounded context",
      );
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not synthesize HTTP routes from *controller.js on generic-node repositories", () => {
    const root = mkdtempSync(join(tmpdir(), "septum-no-fake-ctrl-"));
    try {
      mkdirSync(join(root, "lib"), { recursive: true });
      writeFileSync(
        join(root, "lib/log-controller.js"),
        "class LogController { clientError() {} }\n",
      );

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      repo.setMeta("workspace_root", root);
      repo.setMeta("framework", "generic-node");
      const domainId = repo.upsertDomain(
        "app",
        {
          root: "lib",
          allowed_dependencies: [],
          forbidden_dependencies: [],
          archetypes: { source: "**/*.*" },
        },
        root,
      );
      const fileId = repo.files.upsertFile(
        domainId,
        "lib/log-controller.js",
        "source",
        "abc",
        1,
        100,
        40,
      );
      repo.symbols.replaceFileSymbols(fileId, [
        {
          name: "LogController::clientError",
          kind: "method",
          visibility: "public",
          signature: "clientError()",
          line_start: 1,
          line_end: 1,
        },
      ]);

      const tracer = new CallGraphTracer(repo, root);
      const slices = tracer.traceAllSlices();
      expect(slices).toHaveLength(0);
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is idempotent on repeated verifyContent=true runs when files do not change", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-verify-idempotent-"));
    try {
      mkdirSync(join(root, "lib"), { recursive: true });
      writeFileSync(
        join(root, "lib/helper.js"),
        "module.exports = function helper() { return 1; }\n",
      );

      const db = new SeptumDatabase(":memory:");
      const repo = new SeptumRepository(db.raw);
      const config = SeptumConfigSchema.parse({
        domains: {
          app: {
            root: "lib",
            allowed_dependencies: [],
            forbidden_dependencies: [],
          },
        },
        settings: { enforcement: "warn" },
      });

      const pipeline = new IngestionPipeline(repo, root);
      const first = await pipeline.run(config, { verifyContent: true });
      expect(first.files_updated).toBe(1);

      const second = await pipeline.run(config, { verifyContent: true });
      expect(second.files_updated).toBe(0);
      expect(second.files_skipped).toBe(1);
      db.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
