import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("Optimized 5 CLI Commands Suite", () => {
  const septumBin = join(import.meta.dir, "../../bin/septum.ts");

  it("lists exactly the 5 supported commands in --help", () => {
    const res = spawnSync("bun", ["run", septumBin, "--help"], {
      encoding: "utf-8",
      timeout: 5000,
    });

    expect(res.status).toBe(0);
    const output = res.stdout || "";

    // The 5 active commands must be present
    expect(output).toContain("init");
    expect(output).toContain("sync");
    expect(output).toContain("check");
    expect(output).toContain("hook");
    expect(output).toContain("serve");

    // The removed commands must NOT be listed under COMMANDS
    expect(output).not.toContain("feature");
    expect(output).not.toContain("topology");
    expect(output).not.toContain("ingest ");
    expect(output).not.toContain("query [domain]");
    expect(output).not.toContain("locate <query>");
    expect(output).not.toContain("slice <route|intent>");
  });

  it("rejects removed commands with exit code 1", () => {
    const removedCommands = [
      "ingest",
      "query",
      "locate",
      "slice",
      "feature",
      "topology",
    ];

    for (const cmd of removedCommands) {
      const res = spawnSync("bun", ["run", septumBin, cmd], {
        encoding: "utf-8",
        timeout: 5000,
      });

      expect(res.status).toBe(1);
      const combined = (res.stdout || "") + (res.stderr || "");
      expect(combined).toContain(`[Septum] Unknown command: '${cmd}'`);
    }
  });

  it("runs sync command without errors", () => {
    const res = spawnSync("bun", ["run", septumBin, "sync", "--json"], {
      encoding: "utf-8",
      timeout: 10000,
    });

    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.files_scanned).toBeDefined();
    expect(parsed.symbols_indexed).toBeDefined();
  });

  it("emits machine-readable JSON for check --json", () => {
    const root = mkdtempSync(join(tmpdir(), "septum-check-json-"));
    try {
      const init = spawnSync("git", ["init", "-q"], {
        cwd: root,
        encoding: "utf-8",
      });
      expect(init.status).toBe(0);
      const result = spawnSync(
        "bun",
        ["run", septumBin, "check", "--json", "--staged"],
        {
          cwd: root,
          encoding: "utf-8",
          timeout: 10000,
        },
      );

      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.status).toBe("clean");
      expect(parsed.violations).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("forwards --domain on check and lists classify/daemon/update in --help", () => {
    const helpRes = spawnSync("bun", ["run", septumBin, "--help"], {
      encoding: "utf-8",
      timeout: 5000,
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("classify");
    expect(helpRes.stdout).toContain("--domain");
    expect(helpRes.stdout).toContain("daemon");
    expect(helpRes.stdout).toContain("update");

    const root = mkdtempSync(join(tmpdir(), "septum-check-domain-"));
    try {
      const checkRes = spawnSync(
        "bun",
        ["run", septumBin, "check", "--domain", "missing"],
        {
          cwd: root,
          encoding: "utf-8",
          timeout: 10000,
        },
      );
      const combined = (checkRes.stdout || "") + (checkRes.stderr || "");
      expect(combined).toContain("No domains registered");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
