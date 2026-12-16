import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { initializeDatabaseSchema } from "../../src/core/database/schema.ts";
import { SeptumRepository } from "../../src/core/database/repository.ts";
import { SeptumConfigSchema } from "../../src/core/config/schema.ts";
import { IngestionPipeline } from "../../src/core/ingestion/pipeline.ts";
import { auditWorkspaceArchitecture } from "../../src/core/architecture/audit-architecture.ts";
import { MapToolSchema } from "../../src/mcp/schemas/map.ts";
import { formatMapAsText } from "../../src/mcp/formatters/compact-text.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 3 opt-in risk signals (include_risk_signals)", () => {
  it("detects filesystem TOCTOU and partial contract copy only when includeRiskSignals is enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "septum-p3-risk-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "src"), { recursive: true });

    writeFileSync(
      join(dir, "src/types.ts"),
      [
        "export interface ItemContract {",
        "  id: string;",
        "  name: string;",
        "  root: string;",
        "  role?: string;",
        "}",
      ].join("\n"),
      "utf-8",
    );

    writeFileSync(
      join(dir, "src/lock.ts"),
      [
        'import { existsSync, unlinkSync, openSync, fstatSync, closeSync } from "node:fs";',
        'import type { ItemContract } from "./types.ts";',
        "export function unsafeCleanup(lockPath: string) {",
        "  if (existsSync(lockPath)) {",
        "    unlinkSync(lockPath);",
        "  }",
        "}",
        "export function safeCleanup(lockPath: string) {",
        '  const fd = openSync(lockPath, "r");',
        "  fstatSync(fd);",
        "  closeSync(fd);",
        "  unlinkSync(lockPath);",
        "}",
        "export function cloneContract(src: ItemContract): ItemContract {",
        "  return { id: src.id, name: src.name, root: src.root };",
        "}",
      ].join("\n"),
      "utf-8",
    );

    const db = new Database(":memory:");
    initializeDatabaseSchema(db);
    const repo = new SeptumRepository(db);
    const cfg = SeptumConfigSchema.parse({
      domains: { core: { root: "src" } },
    });
    const pipeline = new IngestionPipeline(repo, dir);
    await pipeline.run(cfg);

    const defaultReport = await auditWorkspaceArchitecture(repo, cfg, dir);
    expect(defaultReport.risk_signals).toBeUndefined();

    const optInReport = await auditWorkspaceArchitecture(
      repo,
      cfg,
      dir,
      undefined,
      {
        includeRiskSignals: true,
      },
    );
    expect(optInReport.score).toBe(defaultReport.score);
    expect(optInReport.risk_signals?.filesystem_toctou_risks.length).toBe(1);
    expect(
      optInReport.risk_signals?.filesystem_toctou_risks[0]?.function_name,
    ).toBe("unsafeCleanup");
    expect(optInReport.risk_signals?.partial_contract_copies.length).toBe(1);
    expect(
      optInReport.risk_signals?.partial_contract_copies[0]?.dropped_fields,
    ).toEqual(["role"]);

    const parsedArgs = MapToolSchema.parse({
      action: "audit_architecture",
      includeRiskSignals: true,
    });
    expect(parsedArgs.include_risk_signals).toBe(true);

    const text = formatMapAsText(
      optInReport as unknown as Record<string, unknown>,
    );
    expect(text).toContain(
      "## Risk Signals (Opt-In): 1 FS TOCTOU risk(s) | 1 partial contract cop(ies)",
    );
  });
});
