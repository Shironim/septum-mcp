# Septum

> **Local codebase intelligence and architecture boundary guard for AI coding agents.**

[![Version: 0.8.0](https://img.shields.io/badge/Version-0.8.0-blue)](package.json)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun-black?logo=bun)](https://bun.sh)
[![Protocol: Model Context Protocol](https://img.shields.io/badge/Protocol-MCP-green)](https://modelcontextprotocol.io/)
[![Database: SQLite WAL](<https://img.shields.io/badge/Database-SQLite%20(bun:sqlite)-003B57?logo=sqlite>)](https://sqlite.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

Septum is a local static-analysis MCP server and CLI that keeps AI coding agents oriented and within architectural boundaries. Instead of reading entire files or guessing module rules, agents query a local SQLite AST index (`.septum/septum.db`) for compact domain maps, budget-bounded symbol context, static flow slices, and deterministic import/boundary checks before and after edits.

---

## What It Does

- **Domain Map & Discovery (`septum_map`):** Provides a compact navigation catalog of domains, file import relationships, static entrypoints, and index health—and lets you register or update allowed/forbidden domain dependencies.
- **Bounded Symbol Context & Impact (`septum_symbol`):** Locates declarations across the codebase, retrieves bounded implementation context (deep TypeScript reference context within `budget_bytes`, or bounded polyglot source inspection), and reports static dependents and caller hints.
- **Static Flow Tracing (`septum_slice`):** Traces static relationship chains from supported application entrypoints (`query`, `controller_file`, `max_depth`) across layers, showing relationship evidence or `unknown` for each node.
- **Architecture Boundary Guard (`septum_boundary`):** Validates proposed file imports against domain rules before writing (`scope: "file"`), checks staged Git changes before commit (`scope: "staged"`), and audits circular or cross-domain violations (`scope: "domain"`, `scope: "all"`).
- **MCP App UI, Resources & Prompts (`septum_app`, `ui://septum/app.html`):** Ships an interactive MCP App panel (Architecture, Slice, and Boundary views) for compatible hosts, read-only `septum://` workspace resources (`domains`, `health`, `boundaries`, `apps`, `domain/{name}`), and five workflow prompts (`open-apps`, `audit-coupling`, `check-staged`, `plan-refactor`, `trace-feature`).

### Language Support & Analysis Scope

- **AST & Declarations (`web-tree-sitter` + TypeScript compiler fallback):** Partial declaration extraction for TypeScript, JavaScript, PHP, Python, Go, Rust, Java, C#, Ruby, Blade, and embedded scripts in Vue, Astro, and Svelte. TypeScript and TSX files automatically fall back to the TypeScript compiler parser when `tree-sitter-wasms` hits syntax recovery on newer syntax. Deep context (`context_mode: "deep"`) targets `.ts`, `.tsx`, `.mts`, and `.cts` files.
- **Entrypoint Adapters:** Selected patterns in Laravel (including `Route::match(['get', 'post'], ...)` emitting one route per verb), Symfony, MCP/CLI, NestJS (including `@Sse()` and `@Version(...)`), Express, Fastify, Hono, Elysia, Nitro (`nitro-semantic.ts`), Next.js App Router, FastAPI (including `@router.websocket(...)` as `WS`), Django, Flask, and Go.
- **Language Adapter Registry:** Language capability descriptors are isolated under `src/languages/` backed by `src/core/parser/language-ports.ts`, with pure PHP extraction helpers split into `src/core/slice/laravel-php-helpers.ts`.
- **Import Resolution:** Supported patterns across JS/TS, PHP, Python manifests/lockfiles, Go workspaces/replacements, Rust Cargo/modules, Ruby literal requires/gems, Java source projects, and C# namespaces/project references.

> **Static Analysis Scope:** Septum evaluates source files and dependency policies statically—it does not execute the target application or establish complete runtime call graphs. Application behavior still requires application tests. See [tools overview](docs/site/tools/index.md) and [import resolution](docs/site/architecture/import-resolution.md) for full tool contracts and known limits.

---

## Installation

### Option 1: Standalone Binary

Precompiled executables bundle the runtime:

**Linux & macOS:**

```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/septum-mcp/master/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Shironim/septum-mcp/master/install.ps1 | iex
```

> **Manual Downloads:** Binaries are also available on [GitHub Releases](https://github.com/Shironim/septum-mcp/releases) for `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, and `windows-x64.exe`.

### Option 2: Via Bun

If you already use [Bun](https://bun.sh):

```bash
bun add -g @dimassetoid/septum-mcp
```

You can also invoke it directly with `bunx @dimassetoid/septum-mcp <command>`.

---

## Quick Start

### 1. Initialize a Workspace

Run `septum init` in your project root:

```bash
septum init
# or via bunx:
bunx @dimassetoid/septum-mcp init
```

Initialization performs three steps:

1. **Infers Project Structure:** Uses supported manifests and directory layouts to propose domain boundaries and dependency policies.
2. **Indexes Supported Source:** Extracts declarations, imports, and static entrypoints into `.septum/septum.db`.
3. **Scaffolds Agent Integrations:** Writes MCP configs, skills, and hook/plugin artifacts for the 4 supported harnesses:
   - **Antigravity** (`.agents/` skills, rules, hooks)
   - **Claude Code** (`.claude/`, `.mcp.json`)
   - **Codex** (`.codex/` skills, hooks, `config.toml`)
   - **OpenCode** (`.opencode/skills/`, `.opencode/plugins/septum.ts`, `opencode.json`)

### 2. Manual MCP Client Configuration (Optional)

If your MCP client is not configured via `septum init`, add Septum to your harness MCP config (e.g. `.mcp.json` or `~/.gemini/antigravity/mcp_config.json`):

```json
{
  "mcpServers": {
    "septum": {
      "command": "septum",
      "args": ["serve"]
    }
  }
}
```

_(Or use `"command": "bunx", "args": ["@dimassetoid/septum-mcp", "serve"]` when invoking through Bun.)_

---

## CLI Reference

| Command                                                                                                                       | Description                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `septum init [--yes] [--harness <list>] [--force]`                                                                            | Scaffold or refresh Septum-managed agent integrations (4 harnesses) and update `.septum/septum.db` topology/index by default while preserving user hooks and other MCP servers; `--force` overwrites user-customized managed configs |
| `septum sync [--rebuild] [--prune-empty] [--json]`                                                                            | Synchronize AST and update `.septum/septum.db` using `git-delta`, adaptive parallel Tree-sitter worker pool (`SEPTUM_DISABLE_WORKERS=1`), or full scan (`--rebuild` forces full re-parse)                                            |
| `septum classify <path> <label> [--note <text>] [--remove] [--json]`                                                          | Confirm and store (or remove) a label in SQLite for an unclassified non-domain folder                                                                                                                                                |
| `septum check [--strict] [--staged] [--domain <name>] [--baseline \| --save-baseline \| --clear-baseline] [--force] [--json]` | Verify boundary rules, detect leaks/cycles, and diff or manage legacy baseline snapshots                                                                                                                                             |
| `septum stats [workspace] [--json]`                                                                                           | Summarize recent MCP tool calls, error rates, and latency/size percentiles from `.septum/septum.log`                                                                                                                                 |
| `septum hook pre-write [--claude\|--codex\|--opencode\|--exit-code-2]`                                                        | Reconstruct supported candidate edits from stdin and evaluate their imports (interception depends on client hook configuration)                                                                                                      |
| `septum serve [--no-daemon]`                                                                                                  | Start the MCP server (auto-attaches/spawns shared user daemon via `$XDG_RUNTIME_DIR/septum-mcp/daemon.sock` or `~/.septum/run/daemon.sock`; override via `SEPTUM_DAEMON_DIR`, or pass `--no-daemon` / `SEPTUM_NO_DAEMON=1`)          |
| `septum daemon status \| stop`                                                                                                | Inspect or stop the shared local Septum background daemon (`SEPTUM_DAEMON_DIR`, `SEPTUM_DAEMON_IDLE_MS`)                                                                                                                             |
| `septum update [version] [--check] [--json]`                                                                                  | Update Septum to the latest (or specified) version across `standalone`, `bun-global`, or `npm-global` installations                                                                                                                  |

---

## Programmatic API (`createSeptumEngine`)

Embed Septum in-process without spawning an MCP stdio child process:

```ts
import { createSeptumEngine } from "@dimassetoid/septum-mcp";

const engine = createSeptumEngine({ workspacePath: process.cwd() });
try {
  await engine.sync();
  const catalog = await engine.map({
    dependency_granularity: "file",
    include_analysis: true,
  });
  const boundary = await engine.checkBoundary({ scope: "all" });
  console.log(catalog.health, boundary.status);
} finally {
  await engine.close();
}
```

---

## Documentation

- [Tools Overview & Limits](docs/site/tools/index.md) — Tool behaviors, language coverage, and verification scope
- [MCP Resources, Prompts & Apps](docs/site/guide/resources-and-prompts.md) — Workspace resources, workflow playbooks, and the Septum Architecture UI
- [Hooks & Git Integration](docs/site/guide/hooks.md) — Pre-write CLI hooks, shell wrappers, and pre-commit checks
- [Symbol Context Contract](docs/site/contracts/symbol-context-contract.md) — Deep context selection, byte budgets, and pagination
- [Import Resolution](docs/site/architecture/import-resolution.md) — Supported static targets and unresolved boundaries

---

## License

[MIT](LICENSE) © shironim
