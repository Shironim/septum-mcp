import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSeptumEngine } from "../../src/index.ts";

const cleanupDirs: string[] = [];

function createTempRepo(): {
  root: string;
  put: (rel: string, content: string) => void;
} {
  const root = mkdtempSync(join(tmpdir(), "septum-p2-"));
  cleanupDirs.push(root);
  const put = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  };
  return { root, put };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("septum P2 cleanup regressions", () => {
  it("createSeptumEngine().checkBoundary includes workspace_root in returned payload", async () => {
    const { root, put } = createTempRepo();
    put("package.json", '{"name":"septum-p2-fixture"}\n');
    put("src/core/a.ts", "export const a = 1;\n");
    const engine = createSeptumEngine({ workspacePath: root });
    try {
      const payload = await engine.checkBoundary({ scope: "all" });
      expect(payload.workspace_root).toBeTruthy();
    } finally {
      await engine.close();
    }
  });

  it("discovers top-level pnpm-workspace.yaml dirs, matches Next.js [param] routes, and keeps compact formatters deduplicated", async () => {
    const { TopologyDetector } =
      await import("../../src/core/discovery/topology-detector.ts");
    const { selectSliceTarget } =
      await import("../../src/core/resolver/slice-selection.ts");
    const { formatImpactAsText, formatBoundaryAsText } =
      await import("../../src/mcp/formatters/compact-text.ts");

    const { root, put } = createTempRepo();
    put("pnpm-workspace.yaml", "packages:\n  - api\n  - app\n  - packages/*\n");
    put("api/src/index.ts", "export const api = 1;\n");
    put("app/src/index.ts", "export const app = 1;\n");
    put("packages/shared/src/index.ts", "export const shared = 1;\n");

    const topo = TopologyDetector.detect(root);
    expect(Object.keys(topo.domains)).toEqual(
      expect.arrayContaining(["api", "app", "shared"]),
    );

    const match = selectSliceTarget(
      [
        {
          id: 1,
          http_method: "POST",
          route_uri: "/api/workspaces/:idOrSlug/upload-url",
          route_name: null,
          domain_id: "web",
          controller_class: "Route",
          action_name: "POST",
          controller_file:
            "apps/web/app/api/workspaces/[idOrSlug]/upload-url/route.ts",
          controller_line: 1,
          entry_kind: "http",
          architecture_style: "nextjs",
          execution_chain_json: "[]",
        } as any,
      ],
      "POST /api/workspaces/[idOrSlug]/upload-url",
      3,
      "apps/web/app/api/workspaces/[idOrSlug]/upload-url/route.ts",
    );
    expect("record" in match && match.record.route_uri).toBe(
      "/api/workspaces/:idOrSlug/upload-url",
    );

    const impactText = formatImpactAsText({
      found_in_index: true,
      target_symbol: "createError",
      call_sites: [
        {
          file: "a.ts",
          line: 10,
          caller: "a.ts:10",
          kind: "call",
          domain: "errors",
        },
      ],
    });
    expect(impactText).toContain("- a.ts:10 [call, errors]");
    expect(impactText).not.toContain("a.ts:10 a.ts:10");

    const boundaryText = formatBoundaryAsText({
      status: "rejected",
      violations: [
        {
          rule: "circular_dependency",
          file: "a.ts",
          line: 1,
          source_domain: "a",
          target_domain: "b",
          message: "cycle",
        },
      ],
      circular_dependencies: [{ cycle: ["a", "b", "a"] }],
    });
    expect(boundaryText).not.toContain("## Circular Dependencies");
  });
});
