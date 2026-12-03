import { parseArgs } from "node:util";
import { SEPTUM_VERSION, checkRuntimeVersion, formatUpdateNotice, type RuntimeVersionMeta } from "../core/runtime/version-check.ts";

export async function runCLI(
  argv: string[],
  handlers?: { serve?: () => Promise<void> }
): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv.slice(2),
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        force: { type: "boolean", short: "f" },
        yes: { type: "boolean", short: "y" },
        harness: { type: "string" },
        json: { type: "boolean" },
        strict: { type: "boolean" },
        staged: { type: "boolean" },
        baseline: { type: "boolean" },
        "save-baseline": { type: "boolean" },
        "clear-baseline": { type: "boolean" },
        "prune-empty": { type: "boolean" },
        note: { type: "string" },
        remove: { type: "boolean" },
      },
      allowPositionals: true,
      strict: false,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`\x1b[31m[Septum Error]\x1b[0m ${message}`);
    process.exit(1);
  }

  const { values: flags, positionals } = parsed;
  const command = positionals[0];

  if (flags.version || command === "version") {
    console.log(`Septum v${SEPTUM_VERSION}`);
    const meta = await checkRuntimeVersion({ timeoutMs: 1200 });
    const notice = formatUpdateNotice(meta);
    if (notice) {
      console.log(notice);
    }
    return;
  }

  if (flags.help || !command || command === "help") {
    const meta = await checkRuntimeVersion({ timeoutMs: 1000 });
    printHelp(meta);
    return;
  }

  try {
    switch (command) {
      case "init": {
        const { handleInitCommand } = await import("./commands/init.ts");
        const force = Boolean(flags.force);
        const yes = Boolean(flags.yes);
        const rawHarness = typeof flags.harness === "string" ? flags.harness : undefined;
        const harnesses = rawHarness
          ? rawHarness.split(",").map((h) => h.trim()).filter(Boolean)
          : undefined;
        await handleInitCommand({ force, yes, harnesses });
        break;
      }

      case "sync": {
        const { handleSyncCommand } = await import("./commands/sync.ts");
        const json = Boolean(flags.json);
        const pruneEmpty = Boolean(flags["prune-empty"]);
        await handleSyncCommand({ json, pruneEmpty });
        break;
      }

      case "classify": {
        const { handleClassifyCommand } = await import("./commands/classify.ts");
        const path = positionals[1];
        const label = positionals[2];
        const note = typeof flags.note === "string" ? flags.note : undefined;
        const remove = Boolean(flags.remove);
        const json = Boolean(flags.json);
        await handleClassifyCommand({ path, label, note, remove, json });
        break;
      }

      case "check": {
        const { handleCheckCommand } = await import("./commands/check.ts");
        const strict = Boolean(flags.strict);
        const staged = Boolean(flags.staged);
        const json = Boolean(flags.json);
        const baseline = Boolean(flags.baseline);
        const saveBaseline = Boolean(flags["save-baseline"]);
        const clearBaseline = Boolean(flags["clear-baseline"]);
        const force = Boolean(flags.force);
        await handleCheckCommand({ strict, staged, json, baseline, saveBaseline, clearBaseline, force });
        break;
      }

      case "stats": {
        const { handleStatsCommand } = await import("./commands/stats.ts");
        handleStatsCommand(positionals[1] ?? process.cwd(), Boolean(flags.json));
        break;
      }

      case "serve": {
        const { handleServeCommand } = await import("./commands/serve.ts");
        await handleServeCommand(handlers?.serve);
        break;
      }

      case "hook": {
        const { handleHookCommand } = await import("./commands/hook.ts");
        await handleHookCommand(argv.slice(2));
        break;
      }

      default: {
        console.error(`[Septum] Unknown command: '${command}'`);
        console.error("Run 'septum --help' for available commands.");
        process.exit(1);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`\x1b[31m[Septum Error]\x1b[0m ${message}`);
    process.exit(1);
  }
}

function printHelp(versionMeta?: RuntimeVersionMeta): void {
  const notice = versionMeta ? formatUpdateNotice(versionMeta) : null;
  console.log(`
Septum — Deterministic Bounded-Context & Architecture Guard
Version: v${SEPTUM_VERSION}${notice ? `\n\n${notice}` : ""}

USAGE:
  septum <command> [options]
  septum [flags]

COMMANDS:
  Core Lifecycle & Indexing:
    init                  Initialize configuration, gitignore, pre-commit hook, and catalog
                          Flags: -f, --force (regenerate Septum-owned hooks & harness artifacts)
    sync                  Codebase AST synchronization and catalog update (full or incremental)
                          Flags: --prune-empty, --json
    classify <path> <lbl> Confirm and label an unclassified non-domain folder (e.g. tooling, fixtures)
                          Flags: --note <text>, --remove, --json

  Boundary & Enforcement:
    check                 Audit codebase for cross-domain boundary violations
                          Flags: --strict, --staged, --baseline, --save-baseline, --clear-baseline, --force, --json
    hook [subhook]        Internal pre-tool guardrail hook (e.g. pre-write)

  Daemon & Protocol:
    serve                 Start Model Context Protocol (MCP) server over stdio
    stats [workspace]     Summarize recent MCP tool logs (supports --json)

GLOBAL FLAGS:
  -h, --help              Show this help message
  -v, --version           Show current version
`);
}
