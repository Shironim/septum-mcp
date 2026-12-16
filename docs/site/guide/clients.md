---
title: Client Integration
description: Configure Septum MCP across Antigravity, Claude Code, Codex, and OpenCode.
badge: Guide
---

Septum speaks the **Model Context Protocol (MCP)** over standard input and output (`stdio`) via `septum serve`.

## Automatic Scaffolding via `septum init`

During `septum init` (or non-interactively via `--harness`), Septum can scaffold skills, rules, MCP configurations, and pre-write boundary guards for supported agent environments:

- **Antigravity**: Project skills & rules in `.agents/` (`.agents/skills/use-septum/SKILL.md`, `.agents/rules/septum-boundary.md`) plus hook templates in `.agents/hooks.json` and `.agents/hooks/`. Because Antigravity loads MCP servers and hooks globally, copy the hook entries/scripts to `~/.gemini/antigravity/` (IDE) or `~/.gemini/antigravity-cli/` (CLI) and register `septum serve` in `~/.gemini/antigravity/mcp_config.json` or `~/.gemini/antigravity-cli/mcp_config.json`.
- **Claude Code**: Skills and hook scripts in `.claude/`, MCP configs in `.claude/mcp.json` and `.mcp.json`, and `PreToolUse` hook wiring in `.claude/settings.json` (invoking `septum-pre-write.sh --claude`).
- **OpenAI Codex**: Skills and hook scripts in `.codex/`, `PreToolUse` hooks in `.codex/hooks.json` (invoking `septum-pre-write.sh --codex`), and MCP config in `.codex/config.toml`.
- **OpenCode**: Skills in `.opencode/skills/use-septum/SKILL.md`, an OpenCode v2 plugin boundary guard in `.opencode/plugins/septum.ts` (`execute.before` hook), and MCP config in `opencode.json`.

> **Verification Note:** Generating configuration or hook files does not confirm that a particular client has enabled hooks or that its edit matcher covers every tool invocation. Verify client settings directly when relying on automatic hook enforcement.

---

## Manual MCP Client Configuration

If you configure your MCP client manually, point it to `septum serve` (or via `bunx`).

### Using the Standalone Binary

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

### Using `bunx`

```json
{
  "mcpServers": {
    "septum": {
      "command": "bunx",
      "args": ["@dimassetoid/septum-mcp", "serve"]
    }
  }
}
```

---

## Multi-Repository & Workspace Selection

When working across multiple workspaces or nested directories, supply `workspace_path` explicitly on MCP tool calls. The MCP workspace manager rejects unsuitable directories such as the filesystem root, user home directory, or app host directories, and relies on explicit `workspace_path` hints, file paths, or MCP `roots/list` entries to isolate each project's `.septum/septum.db`.
