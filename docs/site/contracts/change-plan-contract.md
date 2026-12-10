---
title: Hooks & Pre-Write Checks
description: How Septum's pre-write hook, OpenCode plugin, and Git pre-commit check validate imports before edits land.
badge: Hooks
---

`septum init` can scaffold editor/agent pre-write hooks and a Git pre-commit hook (`septum check --staged`) while preserving your existing unrelated hooks.

## Pre-Write Hook (`septum hook pre-write`)

`septum hook pre-write` reads a JSON edit payload from `stdin`, reconstructs the proposed file content, extracts its imports, and checks them against the module rules stored in `.septum/septum.db`.

- **Supported payload formats**: Full file content (`content` / `CodeContent`), targeted string replacements (`old_string` / `TargetContent`), multi-chunk edits (`edits` / `ReplacementChunks`), and Codex `apply_patch` diffs.
- **Exit codes & client output contracts**:
  - **Default (Antigravity JSON mode):** Policy violations print `{"decision": "deny", "reason": "..."}` to `stdout` (plus reason to `stderr`) and exit with code `1` (or `2` with `--exit-code-2`). When an edit is allowed or skipped, default mode prints `{"decision": "ask"}` to `stdout` and exits `0` so Antigravity defers to its normal permission flow rather than auto-approving writes.
  - **Client quiet-stdout flags (`--claude`, `--codex`, `--opencode`):** Policy violations write the reason to `stderr`, keep `stdout` empty, and exit with code `2`; allow/skip exits `0` with empty `stdout`.
  - **Uninitialized / unmapped files:** If `.septum/septum.db` does not exist, the hook exits `0`; files outside any mapped domain or in recognized Antigravity artifact paths pass without blocking.
- **OpenCode Plugin:** For OpenCode, `septum init` deploys `.opencode/plugins/septum.ts` (`execute.before` plugin hook) instead of shell wrapper hooks.
- **Scope limits**: The pre-write hook checks **proposed import rules only**—not full dependency cycles or runtime behavior. Use `septum_boundary` or `septum check --staged` for full audits.

## Git Pre-Commit Check

The generated Git pre-commit hook runs:

```bash
septum check --staged
```

- In **`warn`** mode (default), `septum check` reports violations and exits `0` (advisory).
- In **`strict`** mode (`septum check --staged --strict`), violations, unresolved imports, or unindexed workspaces exit `1` and block the commit.

## Index Freshness & Watcher

While the MCP server is running, Septum's built-in file watcher keeps `.septum/septum.db` updated in-process—so default harness configs do not need a separate `PostToolUse` shell hook. For CLI-only workflows, `septum-post-write.sh` is still available and coalesces bursts using `.septum/sync.lock`.
