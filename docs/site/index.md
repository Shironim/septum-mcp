---
title: Introduction
description: Local codebase map, symbol index, and module boundary checker for AI coding agents.
badge: v0.8.0
---

**Septum** (`@dimassetoid/septum-mcp`) is a local MCP server and CLI that helps AI coding agents navigate multi-language repositories and respect module dependency rules.

It indexes declarations, static imports, module ownership, and application entrypoints into a local SQLite database (`.septum/septum.db`).

## What Septum Does

| Tool              | What it does                                                                                                                                                                                                                                                                                                            |
| :---------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `septum_map`      | Lists modules/domains, dependency rules, file relationships, and entrypoints (`catalog`); audits architecture patterns, layer policy, DIP, cohesion, and refactoring roadmaps (`audit_architecture`); registers domains (`register`); runs incremental re-indexing (`sync`); and labels uncovered folders (`classify`). |
| `septum_symbol`   | Finds symbols across languages (`locate`), reads bounded source (`read_slice`, `context`) or referenced declarations (`context`, with `target_mode: "full"                                                                                                                                                              | "summary"`), and reports static dependents (`impact`).                                          |
| `septum_slice`    | Traces static relationships from HTTP routes, controllers, jobs, or CLI commands across layers.                                                                                                                                                                                                                         |
| `septum_boundary` | Checks proposed imports before writing (`file`), audits modules or the whole repo (`domain`, `all`), or checks Git staged (`staged`) and working-tree (`working_tree`) changes (supports per-call `enforcement: "strict"                                                                                                | "warn"`). Baseline diffing is available with `all`, `domain`, and `staged`, not `working_tree`. |
| `septum_app`      | Opens the interactive **Septum Architecture** MCP App UI (`ui://septum/app.html`) in the side pane or sidebar.                                                                                                                                                                                                          |

Septum also exposes five read-only `septum://` / `ui://` resources, one resource template (`septum://domain/{name}`), five workflow prompts, and CLI commands (`init`, `sync`, `classify`, `check`, `stats`, `update`, `hook pre-write`, `serve`, `daemon`).

## Supported Languages

- **Declarations & Imports**: TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`), JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`), Go, PHP (including Blade), Python, Rust, Java, C#, Ruby, and embedded scripts in Vue, Astro, and Svelte.
- **TypeScript Fallback**: `.ts` and `.tsx` files automatically fall back to the official TypeScript compiler parser when Tree-Sitter hits syntax recovery on newer syntax.
- **Entrypoint Detection**: Selected patterns in Go, Laravel (including `Route::match`), Symfony, NestJS (including `@Sse()` and `@Version()`), Express, Fastify, Hono, Elysia, Nitro, Next.js App Router, FastAPI (including `@router.websocket`), Django, Flask, and MCP/CLI apps.

## Static Analysis Limits (Important)

Septum analyzes source files and declared module rules **statically**—it does not execute your code.

- A static import confirms a dependency relationship, not that a specific function runs at runtime.
- Results can return `unknown` or `partial` when files are unindexed, stale, or use dynamic imports; `unknown` is never treated as approval.
- Output defaults to compact `"text"` mode (`format: "json"` is also available). `septum_boundary` supports `max_bytes` response caps, while `septum_symbol` deep context enforces `budget_bytes` caps.
