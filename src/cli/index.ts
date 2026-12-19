import { parseArgs } from "node:util";
import {
  SEPTUM_VERSION,
  checkRuntimeVersion,
  formatUpdateNotice,
  type RuntimeVersionMeta,
} from "../core/runtime/version-check.ts";

export interface CliHandlers {
  serve?: () => Promise<void>;
  daemonWorker?: () => Promise<void>;
  daemonStatus?: () => unknown | Promise<unknown>;
  daemonStop?: () => unknown | Promise<unknown>;
}

export async function runCLI(
  argv: string[],
  handlers?: CliHandlers,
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
        agent: { type: "string" },
        path: { type: "string", short: "p" },
        root: { type: "string" },
        json: { type: "boolean" },
        strict: { type: "boolean" },
        staged: { type: "boolean" },
        domain: { type: "string" },
        baseline: { type: "boolean" },
        "save-baseline": { type: "boolean" },
        "clear-baseline": { type: "boolean" },
        "prune-empty": { type: "boolean" },
        rebuild: { type: "boolean" },
        note: { type: "string" },
        remove: { type: "boolean" },
        check: { type: "boolean" },
        "no-daemon": { type: "boolean" },
        "daemon-worker": { type: "boolean" },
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
  if (flags["daemon-worker"]) {
    if (!handlers?.daemonWorker) {
      throw new Error(
        "MCP daemon worker runner was not injected by the composition root.",
      );
    }
    await handlers.daemonWorker();
    return;
  }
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
        const allowedInitFlags = new Set([
          "help",
          "version",
          "force",
          "yes",
          "harness",
          "agent",
          "path",
          "root",
        ]);
        const unknownFlags = Object.keys(flags).filter(
          (k) => !allowedInitFlags.has(k),
        );
        if (unknownFlags.length > 0 || positionals.length > 2) {
          throw new Error(
            `Unknown init option(s): ${unknownFlags.map((k) => `--${k}`).join(", ") || positionals.slice(2).join(" ")}. Usage: septum init [dir] [-p, --path <dir>] [-y, --yes] [-f, --force] [--harness|--agent <list>]`,
          );
        }
        const { handleInitCommand } = await import("./commands/init.ts");
        const force = Boolean(flags.force);
        const yes = Boolean(flags.yes);
        const rawPath =
          typeof flags.path === "string"
            ? flags.path
            : typeof flags.root === "string"
              ? flags.root
              : positionals[1];
        const rawHarness =
          typeof flags.harness === "string"
            ? flags.harness
            : typeof flags.agent === "string"
              ? flags.agent
              : undefined;
        const harnesses = rawHarness
          ? rawHarness
              .split(",")
              .map((h) => h.trim())
              .filter(Boolean)
          : undefined;
        await handleInitCommand({ cwd: rawPath, force, yes, harnesses });
        break;
      }

      case "sync": {
        const { handleSyncCommand } = await import("./commands/sync.ts");
        const json = Boolean(flags.json);
        const pruneEmpty = Boolean(flags["prune-empty"]);
        const rebuild = Boolean(flags.rebuild);
        await handleSyncCommand({ json, pruneEmpty, rebuild });
        break;
      }

      case "classify": {
        const { handleClassifyCommand } =
          await import("./commands/classify.ts");
        const path = positionals[1];
        const label = positionals[2];
        const note = typeof flags.note === "string" ? flags.note : undefined;
        const remove = Boolean(flags.remove);
        const json = Boolean(flags.json);
        await handleClassifyCommand({ path, label, note, remove, json });
        break;
      }

      case "unregister": {
        const { handleUnregisterCommand } =
          await import("./commands/unregister.ts");
        const domain =
          positionals[1] ??
          (typeof flags.domain === "string" ? flags.domain : undefined);
        const json = Boolean(flags.json);
        await handleUnregisterCommand({ domain, json });
        break;
      }

      case "check": {
        const { handleCheckCommand } = await import("./commands/check.ts");
        const strict = Boolean(flags.strict);
        const staged = Boolean(flags.staged);
        const domain =
          typeof flags.domain === "string" ? flags.domain : undefined;
        const json = Boolean(flags.json);
        const baseline = Boolean(flags.baseline);
        const saveBaseline = Boolean(flags["save-baseline"]);
        const clearBaseline = Boolean(flags["clear-baseline"]);
        const force = Boolean(flags.force);
        await handleCheckCommand({
          strict,
          staged,
          domain,
          json,
          baseline,
          saveBaseline,
          clearBaseline,
          force,
        });
        break;
      }

      case "stats": {
        const { handleStatsCommand } = await import("./commands/stats.ts");
        handleStatsCommand(
          positionals[1] ?? process.cwd(),
          Boolean(flags.json),
        );
        break;
      }

      case "serve": {
        const { handleServeCommand } = await import("./commands/serve.ts");
        await handleServeCommand(handlers?.serve);
        break;
      }

      case "daemon": {
        const sub = positionals[1] ?? "status";
        if (sub === "status") {
          if (!handlers?.daemonStatus) {
            throw new Error(
              "MCP daemon status handler was not injected by the composition root.",
            );
          }
          console.log(JSON.stringify(await handlers.daemonStatus(), null, 2));
        } else if (sub === "stop") {
          if (!handlers?.daemonStop) {
            throw new Error(
              "MCP daemon stop handler was not injected by the composition root.",
            );
          }
          console.log(JSON.stringify(await handlers.daemonStop(), null, 2));
        } else {
          console.error(
            `[Septum] Unknown daemon subcommand: '${sub}'. Use 'status' or 'stop'.`,
          );
          process.exit(1);
        }
        break;
      }

      case "hook": {
        const { handleHookCommand } = await import("./commands/hook.ts");
        await handleHookCommand(argv.slice(2));
        break;
      }

      case "update": {
        const { runSelfUpdate } =
          await import("../core/runtime/self-update.ts");
        const check = Boolean(flags.check);
        const json = Boolean(flags.json);
        const version = positionals[1];
        const result = await runSelfUpdate(
          { check, json, version },
          { stopDaemonFn: handlers?.daemonStop },
        );
        if (json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(result.message);
        }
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
    init [dir]            Initialize configuration, gitignore, pre-commit hook, harness skills/hooks, and catalog
                          Flags: -p, --path <dir>, -y, --yes, -f, --force, --harness, --agent <list>
    sync                  Codebase AST synchronization and catalog update (git-delta / parallel parse pool / full)
                          Flags: --rebuild, --prune-empty, --json
    classify <path> <lbl> Confirm and label an unclassified non-domain folder (e.g. tooling, fixtures)
                          Flags: --note <text>, --remove, --json
    unregister <domain>   Remove a declared domain and clean dangling references from SQLite SSOT
                          Flags: --domain <name>, --json

  Boundary & Enforcement:
    check                 Audit codebase for cross-domain boundary violations
                          Flags: --strict, --staged, --domain <name>, --baseline, --save-baseline, --clear-baseline, --force, --json
    hook [subhook]        Internal pre-tool guardrail hook (pre-write; flags: --claude, --codex, --opencode, --exit-code-2)

  Daemon & Protocol:
    serve [--no-daemon]   Start MCP server (auto-attaches/spawns shared user daemon via $XDG_RUNTIME_DIR/septum-mcp/daemon.sock or ~/.septum/run/daemon.sock; or --no-daemon / SEPTUM_NO_DAEMON=1)
    daemon <status|stop>  Inspect or stop the shared local Septum background daemon (SEPTUM_DAEMON_DIR, SEPTUM_DAEMON_IDLE_MS)
    stats [workspace]     Summarize recent MCP tool logs (supports --json)
    update [version]      Update Septum to latest (or specified) version (standalone, bun-global, or npm-global)
                          Flags: --check, --json

ENVIRONMENT VARIABLES:
  SEPTUM_NO_DAEMON=1        Bypass shared local daemon and run stdio server directly
  SEPTUM_DISABLE_WORKERS=1  Disable parallel Tree-sitter parse worker pool (main-thread fallback)

GLOBAL FLAGS:
  -h, --help              Show this help message
  -v, --version           Show current version
`);
}
