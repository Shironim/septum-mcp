import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { installGitHook } from "../../src/cli/commands/init.ts";

describe("Verity pre-commit hook coexistence", () => {
  it("chains onto a Verity pre-commit hook without removing Verity checks", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "septum-verity-coexist-"),
    );
    try {
      const hooksDir = path.join(tmpDir, ".git", "hooks");
      fs.mkdirSync(hooksDir, { recursive: true });
      const hookPath = path.join(hooksDir, "pre-commit");
      const verityHook = `#!/usr/bin/env sh
set -eu
# verity-managed: verify-gate pre-commit
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)"
if command -v verity >/dev/null 2>&1; then
  verity hook verify-gate --git --root "$ROOT" || exit $?
fi
`;
      fs.writeFileSync(hookPath, verityHook, {
        mode: 0o755,
        encoding: "utf-8",
      });

      const first = installGitHook(tmpDir, false);
      expect(first.status).toBe("updated");
      expect(first.isActive).toBe(true);

      const content = fs.readFileSync(hookPath, "utf-8");
      expect(content).toContain("# verity-managed: verify-gate pre-commit");
      expect(content).toContain("verity hook verify-gate --git --root");
      expect(content).toContain(
        "# Septum deterministic boundary pre-commit hook",
      );
      expect(content).toContain("septum check --staged");

      const repeat = installGitHook(tmpDir, false);
      expect(repeat.status).toBe("already_installed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("inserts Septum before legacy `exec verity` hooks so both checks execute", () => {
    const tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "septum-verity-legacy-exec-"),
    );
    try {
      const hooksDir = path.join(tmpDir, ".git", "hooks");
      fs.mkdirSync(hooksDir, { recursive: true });
      const hookPath = path.join(hooksDir, "pre-commit");
      const legacyVerityHook = `#!/usr/bin/env sh
# verity-managed: verify-gate pre-commit
set -eu
ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)"
if command -v verity >/dev/null 2>&1; then
  exec verity hook verify-gate --git --root "$ROOT"
fi
`;
      fs.writeFileSync(hookPath, legacyVerityHook, {
        mode: 0o755,
        encoding: "utf-8",
      });

      const res = installGitHook(tmpDir, false);
      expect(res.status).toBe("updated");
      expect(res.isActive).toBe(true);

      const content = fs.readFileSync(hookPath, "utf-8");
      const septumIdx = content.indexOf(
        "# Septum deterministic boundary pre-commit hook",
      );
      const verityIdx = content.indexOf(
        "# verity-managed: verify-gate pre-commit",
      );
      expect(septumIdx).toBeGreaterThan(-1);
      expect(verityIdx).toBeGreaterThan(septumIdx);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
