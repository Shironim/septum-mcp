import { describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeptumDatabase } from "../../src/core/database/client.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import {
  getLastKnownProjectRoot,
  resolveWorkspaceRoot,
  setLastKnownProjectRoot,
} from "../../src/core/resolver/path-resolver.ts";
import { findRelatedTests } from "../../src/core/retrieval/related-tests.ts";
import { resolveToolAccessMode } from "../../src/mcp/tool-catalog.ts";

describe("Audit hardening regressions", () => {
  it("findRelatedTests filters by methodRegex when a method is specified instead of matching solely on container name", async () => {
    const root = mkdtempSync(join(tmpdir(), "septum-related-tests-"));
    const db = new SeptumDatabase(":memory:");
    const repo = new SeptumRepository(db.raw);
    try {
      mkdirSync(join(root, "tests"), { recursive: true });
      writeFileSync(
        join(root, "tests/matching.test.ts"),
        "import { OrderService } from '../src/order';\nOrderService.cancelOrder(123);\n",
      );
      writeFileSync(
        join(root, "tests/container-only.test.ts"),
        "import { OrderService } from '../src/order';\nOrderService.createOrder({});\n",
      );

      const methodMatches = await findRelatedTests(
        root,
        "OrderService::cancelOrder",
        [],
        repo,
      );
      expect(methodMatches).toEqual(["tests/matching.test.ts"]);

      const containerMatches = await findRelatedTests(
        root,
        "OrderService",
        [],
        repo,
      );
      expect(containerMatches).toEqual([
        "tests/container-only.test.ts",
        "tests/matching.test.ts",
      ]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveToolAccessMode enforces read/write parity across all 5 tools", () => {
    // septum_map
    expect(resolveToolAccessMode("septum_map", {})).toBe("read");
    expect(resolveToolAccessMode("septum_map", { action: "catalog" })).toBe(
      "read",
    );
    expect(resolveToolAccessMode("septum_map", { action: "register" })).toBe(
      "write",
    );
    expect(resolveToolAccessMode("septum_map", { action: "sync" })).toBe(
      "write",
    );
    expect(resolveToolAccessMode("septum_map", { action: "classify" })).toBe(
      "write",
    );

    // septum_symbol
    expect(resolveToolAccessMode("septum_symbol", {})).toBe("write");
    expect(resolveToolAccessMode("septum_symbol", { action: "locate" })).toBe(
      "write",
    );
    expect(resolveToolAccessMode("septum_symbol", { action: "context" })).toBe(
      "read",
    );
    expect(resolveToolAccessMode("septum_symbol", { action: "inspect" })).toBe(
      "read",
    );
    expect(resolveToolAccessMode("septum_symbol", { action: "impact" })).toBe(
      "read",
    );
    expect(
      resolveToolAccessMode("septum_symbol", { action: "read_slice" }),
    ).toBe("read");

    // septum_slice
    expect(resolveToolAccessMode("septum_slice", {})).toBe("write");

    // septum_boundary
    expect(resolveToolAccessMode("septum_boundary", {})).toBe("read");
    expect(resolveToolAccessMode("septum_boundary", { scope: "staged" })).toBe(
      "read",
    );

    // septum_app
    expect(resolveToolAccessMode("septum_app", {})).toBe("read");
  });

  it("resolveWorkspaceRoot does not leak cross-session global state via lastKnownProjectRoot", () => {
    const dirA = mkdtempSync(join(tmpdir(), "septum-root-a-"));
    try {
      setLastKnownProjectRoot(dirA);
      expect(getLastKnownProjectRoot()).toBeUndefined();
      // Calling resolveWorkspaceRoot with an explicit hint must not populate global state.
      resolveWorkspaceRoot(dirA);
      expect(getLastKnownProjectRoot()).toBeUndefined();
    } finally {
      rmSync(dirA, { recursive: true, force: true });
    }
  });
});
