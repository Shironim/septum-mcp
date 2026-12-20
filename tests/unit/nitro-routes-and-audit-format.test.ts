import { describe, expect, test } from "bun:test";
import { nitroRouteFileToEndpoint } from "../../src/core/slice/nitro-semantic";
import { formatMapAsText } from "../../src/mcp/formatters/compact-text";

describe("Nitro file-based route endpoint mapping", () => {
  test("maps server/api and server/routes files to HTTP method and URI", () => {
    expect(nitroRouteFileToEndpoint("server/api/nuxters/index.get.ts")).toEqual(
      {
        method: "GET",
        uri: "/api/nuxters",
      },
    );
    expect(nitroRouteFileToEndpoint("server/api/users/[id].post.ts")).toEqual({
      method: "POST",
      uri: "/api/users/:id",
    });
    expect(nitroRouteFileToEndpoint("server/routes/docs/[...slug].ts")).toEqual(
      {
        method: "ALL",
        uri: "/docs/*slug",
      },
    );
    expect(nitroRouteFileToEndpoint("app/components/Button.vue")).toBeNull();
  });
});

describe("Architecture audit text formatting for 0/0 DIP and partial coverage", () => {
  test("renders DIP Compliance as N/A when total bindings are 0 and shows partial coverage", () => {
    const text = formatMapAsText({
      schema: "septum.architecture_audit.v1",
      status: "success",
      detected_pattern: "Clean Bounded Monolith (no DI class bindings)",
      score: 94,
      coverage: "partial",
      unclassified_folders: 5,
      workspace_revision: 2,
      summary: {
        interface_bindings: 0,
        concrete_bindings: 0,
        dip_compliance_ratio: 1,
      },
      dip_analysis: {
        languages_inspected: ["typescript"],
      },
    });
    expect(text).toContain("N/A — no class DI bindings detected");
    expect(text).toContain("Coverage: partial (unclassified_folders=5)");
  });
});
