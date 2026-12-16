---
title: Installation & Setup
description: Install Septum MCP via standalone binary (default) or Bun/npm and initialize a workspace.
badge: Guide
---

Septum can be installed as a **standalone compiled executable** (recommended, zero runtime dependency), or via **Bun** / **npm**.

## Option 1: Standalone Binary (Default)

The standalone executable bundles its runtime dependencies.

### Linux & macOS

```bash
curl -fsSL https://raw.githubusercontent.com/Shironim/septum-mcp/master/install.sh | bash
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/Shironim/septum-mcp/master/install.ps1 | iex
```

Prebuilt executables are also available on [GitHub Releases](https://github.com/Shironim/septum-mcp/releases).

---

## Option 2: Via Bun or npm

```bash
# Install globally with Bun
bun add -g @dimassetoid/septum-mcp

# Or install globally with npm
npm install -g @dimassetoid/septum-mcp

# Or run on demand
bunx @dimassetoid/septum-mcp --help
```

---

**Runtime requirement:** Packages installed with npm still require `bun` on your `PATH` to run the CLI. The standalone binary does not require a separate Bun installation.

## Workspace Initialization

Run `septum init` inside the root directory of a project to infer initial domains, create `.septum/septum.db`, automatically update `.gitignore` (adding `.septum/*.db*` and `.septum/`), install the Git `pre-commit` hook, and scaffold selected agent integrations:

```bash
cd /path/to/your/project
septum init
```

Pass `--yes` (`-y`) to accept the default harnesses (`antigravity` and `claude`) non-interactively, or `--harness <list>` (comma-separated: `antigravity`, `claude`, `codex`, `opencode`) to select specific harnesses.

Re-running `septum init` refreshes Septum-managed agent integrations and updates `.septum/septum.db` topology/index by default while preserving user hooks and other MCP servers. Pass `--force` (`-f`) to overwrite user-customized managed configs.

---

## CLI Reference

| Command                                                                                                                       | Implemented Behavior                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `septum init [--force\|-f] [--yes\|-y] [--harness <list>]`                                                                    | Infer workspace domains, update `.septum/septum.db` topology/index, update `.gitignore`, scaffold or refresh Septum-managed agent integrations (preserving user hooks and other MCP servers), and synchronize the AST index; `--force` overwrites user-customized managed configs. |
| `septum sync [--rebuild] [--prune-empty] [--json]`                                                                            | Synchronize AST declarations, imports, and the static vertical-slice catalog using `git-delta`, adaptive parallel Tree-sitter worker pool (`SEPTUM_DISABLE_WORKERS=1`), or full scan (`--rebuild` forces full re-parse; `--prune-empty` removes domains with 0 indexed files).     |
| `septum classify <path> <label> [--note <text>] [--remove] [--json]`                                                          | Confirm and label an uncovered non-domain folder in SQLite (e.g. `tooling`, `auxiliary`, `fixtures`, `non_domain`, `ignored`), or remove a label with `--remove`.                                                                                                                  |
| `septum check [--strict] [--staged] [--domain <name>] [--baseline \| --save-baseline \| --clear-baseline] [--force] [--json]` | Synchronize and audit domain boundaries across the workspace or staged Git tree (`--staged`), with optional baseline snapshot management (`--force` saves partial baselines with `--save-baseline`).                                                                               |
| `septum stats [workspace] [--json]`                                                                                           | Summarize recent MCP tool call logs (`septum.log` / `septum.log.1`), durations, response sizes, context savings, and recent errors.                                                                                                                                                |
| `septum update [version] [--check] [--json]`                                                                                  | Check for or install updates for standalone binary, Bun global, or npm global installations.                                                                                                                                                                                       |
| `septum serve [--no-daemon]`                                                                                                  | Start the MCP server (`stdio`), auto-attaching/spawning the shared per-user background daemon (`--no-daemon` or `SEPTUM_NO_DAEMON=1` runs in-process).                                                                                                                             |
| `septum daemon status \| stop`                                                                                                | Inspect or stop the shared local Septum background daemon (`$XDG_RUNTIME_DIR/septum-mcp/daemon.sock` or `~/.septum/run/daemon.sock`, `SEPTUM_DAEMON_DIR`, `SEPTUM_DAEMON_IDLE_MS`).                                                                                                |
| `septum hook pre-write [--codex \| --opencode \| --claude \| --exit-code-2]`                                                  | Read a supported JSON edit payload from `stdin` and check candidate imports against domain policy.                                                                                                                                                                                 |
| `septum help` / `septum version` (`-h`/`--help`, `-v`/`--version`)                                                            | Display CLI command reference or version details.                                                                                                                                                                                                                                  |

_(Note: The package script `ingest` maps to `sync`; `ingest` is not a CLI subcommand.)_
