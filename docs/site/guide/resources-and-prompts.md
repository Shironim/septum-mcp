---
title: Resources, App & Prompts
description: Built-in MCP resources, the interactive Septum Architecture UI, and guided workflow prompts.
badge: v0.8.0
---

Alongside its analysis tools, Septum exposes the `septum_app` MCP App tool, five MCP resources, a resource template (`septum://domain/{name}`), and five workflow prompts.

## Interactive MCP App (`septum_app` & `ui://septum/app.html`)

- **Tool:** [`septum_app`](/docs/tools/septum-app) (`{ "workspace_path"?: "..." }`)
- **UI Resource:** `ui://septum/app.html` (`text/html;profile=mcp-app`)
- **Entrypoints:** Registers `aux_pane` (`"Septum Architecture"`) and `global` (`"Septum"`) UI entrypoints for compatible hosts (such as Antigravity), returning the compact JSON domain catalog (or `NOT_INDEXED` diagnostic) to hydrate the three-tab interactive explorer (**Map**, **Slice**, **Boundary**).

## MCP Resources

All `septum://` data resources accept an optional `?workspace=<path>` query parameter; otherwise they resolve via MCP client roots, the most recently used workspace from tool calls, or the server's initial workspace.

| URI                      | Content Type                | Description                                                                                      |
| :----------------------- | :-------------------------- | :----------------------------------------------------------------------------------------------- |
| `septum://domains`       | `application/json`          | Compact module/domain catalog (same data as `septum_map`).                                       |
| `septum://health`        | `application/json`          | Sync status, last sync time, indexed counts, and watcher state without triggering a re-index.    |
| `septum://boundaries`    | `application/json`          | Workspace-wide static boundary audit (same as `septum_boundary` with `scope: "all"`).            |
| `septum://apps`          | `application/json`          | MCP App entrypoint (`septum_app`), coverage diagnostics, and suggested next actions.             |
| `septum://domain/{name}` | `application/json`          | Detailed view for a single registered module/domain.                                             |
| `ui://septum/app.html`   | `text/html;profile=mcp-app` | Interactive **Septum Architecture** UI panel for exploring domains, slices, and boundary audits. |

## Workflow Prompts

1. **`open-apps`** (`workspace_path?`) — Opens the Septum Architecture UI via `septum_app` when supported and checks index coverage with `septum_map`.
2. **`audit-coupling`** (`domain?`, `workspace_path?`) — Runs `septum_map` and `septum_boundary` to list circular dependencies, forbidden imports with `file:line`, and high fan-out modules.
3. **`check-staged`** (`workspace_path?`) — Runs `septum_boundary(scope: "staged")` before commit and lists any violations with `file:line`.
4. **`plan-refactor`** (`target?`, `workspace_path?`) — Runs `septum_symbol(action: "impact")` and `septum_map` to plan a safe leaf-to-core refactor order.
5. **`trace-feature`** (`query?`, `workspace_path?`) — Traces an entrypoint with `septum_slice` and summarizes each hop with `file:line`.
