import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSeptumEngine } from "../../src/index.ts";

const cleanupDirs: string[] = [];

function createTempRepo(): { root: string; put: (rel: string, content: string) => void } {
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
});
