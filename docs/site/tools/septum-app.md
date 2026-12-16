---
title: septum_app
description: Open the interactive Septum Architecture MCP App UI in compatible clients.
badge: UI Tool
---

`septum_app` opens the interactive **Septum Architecture** MCP App panel (`ui://septum/app.html`) inside MCP clients that support MCP Apps (`@modelcontextprotocol/ext-apps`).

```json
{
  "workspace_path": "/path/to/project"
}
```

---

## Parameters & Metadata

| Parameter        | Behavior                                                          |
| ---------------- | ----------------------------------------------------------------- |
| `workspace_path` | Optional explicit workspace root path in multi-root environments. |

- **UI Resource URI:** `ui://septum/app.html` (`text/html;profile=mcp-app`, `prefersBorder: true`).
- **Visibility:** `["model", "app"]`.
- **Host Entrypoints (`com.google.antigravity/ui`):** Registers both an `aux_pane` entrypoint (`"Septum Architecture"`) and a `global` entrypoint (`"Septum"`).

---

## How It Works

- On an initialized workspace, `septum_app` executes the compact `septum_map(action: "catalog", detail_level: "compact", format: "json")` query and attaches `structuredContent` to hydrate the UI immediately.
- On an uninitialized workspace, it returns a structured `NOT_INDEXED` diagnostic payload so the UI can guide initialization (`septum init` or `septum_map(action: "register")`).
- Inside the MCP App panel, you can switch between active workspaces and inspect three interactive views:
  1. **Map** — Domain topology, dependency rules, and file counts.
  2. **Slice** — Query and inspect static vertical slices.
  3. **Boundary** — Run boundary checks and review violations.
- Preset action buttons in each tab can dispatch follow-up prompts back to the host agent.
