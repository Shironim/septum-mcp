import * as fs from "node:fs";
import * as path from "node:path";
import {
  SEPTUM_OPENCODE_PLUGIN,
  SEPTUM_OPENCODE_PLUGIN_MARKER,
} from "../templates/opencode-plugin.ts";
import {
  SEPTUM_HOOKS_CONFIG,
  SEPTUM_POST_WRITE_SCRIPT,
  SEPTUM_PRE_WRITE_SCRIPT,
} from "../templates/hooks.ts";
import { SEPTUM_RULES_TEMPLATE } from "../templates/rules.ts";
import { SEPTUM_MAP_SKILL_TEMPLATE } from "../templates/skill.ts";

export interface HarnessOption {
  id: string;
  name: string;
  targetFile: string;
  description: string;
  selectedByDefault?: boolean;
}

export const SUPPORTED_HARNESSES: HarnessOption[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    targetFile: ".agents/ (skills, rules, hooks)",
    description:
      "Skills, rules, and hooks for Antigravity AI agents (workspace root: .agents/)",
    selectedByDefault: true,
  },
  {
    id: "claude",
    name: "Claude Code",
    targetFile: ".claude/ (skills, hooks, mcp.json, settings.json) & .mcp.json",
    description: "Skills, hooks, and MCP config for Claude Code",
    selectedByDefault: true,
  },
  {
    id: "codex",
    name: "Codex",
    targetFile: ".codex/ (skills, hooks.json, config.toml)",
    description: "Skills, hooks, and MCP config for OpenAI Codex CLI",
    selectedByDefault: false,
  },
  {
    id: "opencode",
    name: "Opencode",
    targetFile: ".opencode/ (skills, plugins) & opencode.json",
    description: "Skills, plugins, and MCP config for OpenCode AI harness",
    selectedByDefault: false,
  },
];

interface HookCommandEntry {
  type?: string;
  command?: string;
  [key: string]: unknown;
}

interface HookMatcherEntry {
  matcher?: string;
  type?: string;
  command?: string;
  hooks?: HookCommandEntry[];
  [key: string]: unknown;
}

type ConfigReadResult<T = Record<string, any>> =
  | { status: "missing" }
  | { status: "valid"; data: T }
  | { status: "malformed"; error: string; raw: string };

function readJsonConfigFile<T = Record<string, any>>(
  filePath: string,
): ConfigReadResult<T> {
  if (!fs.existsSync(filePath)) return { status: "missing" };
  const raw = fs.readFileSync(filePath, "utf-8");
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {
        status: "malformed",
        error: `Expected JSON object root, found ${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed}`,
        raw,
      };
    }
    return { status: "valid", data: parsed as T };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: "malformed",
      error: `Malformed JSON syntax: ${message}`,
      raw,
    };
  }
}

function writeJsonFile(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf-8");
}

function migrateLegacyClaudeHooksJson(cwd: string, outErrors?: string[]): void {
  const legacyHooksPath = path.join(cwd, ".claude", "hooks.json");
  const result = readJsonConfigFile(legacyHooksPath);
  if (result.status === "missing") return;
  if (result.status === "malformed") {
    if (outErrors)
      outErrors.push(`Malformed JSON in '.claude/hooks.json': ${result.error}`);
    return;
  }
  const data = { ...result.data };
  if (!Object.prototype.hasOwnProperty.call(data, "septum-boundary-guard"))
    return;
  delete data["septum-boundary-guard"];
  if (Object.keys(data).length === 0) {
    fs.unlinkSync(legacyHooksPath);
    console.log(
      "  ✓ Removed legacy '.claude/hooks.json' (Claude Code uses '.claude/settings.json').",
    );
  } else {
    writeJsonFile(legacyHooksPath, data);
    console.log(
      "  ✓ Migrated legacy Septum entry out of '.claude/hooks.json' while preserving user hooks.",
    );
  }
}

export function configureHarness(
  harnessId: string,
  cwd: string = process.cwd(),
  force: boolean = false,
  outErrors?: string[],
): string | null {
  switch (harnessId) {
    case "antigravity": {
      // Antigravity discovers workspace skills & rules from .agents/, while MCP & hooks must be registered globally.
      scaffoldHarnessCustomizations(".agents", cwd, force, outErrors, {
        includeRules: true,
      });
      console.log(
        "  ℹ Antigravity skills & rules are active per-project in '.agents/'.",
      );
      console.log(
        "  ℹ Antigravity MCP & hooks run globally: copy '.agents/hooks.json' + '.agents/hooks/' and register 'septum serve' in ~/.gemini/antigravity/mcp_config.json (IDE) or ~/.gemini/antigravity-cli/mcp_config.json (CLI).",
      );
      return ".agents/ (skills, rules, hooks)";
    }

    case "claude": {
      const configured: string[] = [];

      // 1. Skills in .claude/ (skip .claude/hooks.json; Claude uses .claude/settings.json; never touch CLAUDE.md)
      scaffoldHarnessCustomizations(".claude", cwd, true, outErrors, {
        includeRules: false,
        includeHooks: false,
      });
      ensureHarnessHookScripts(".claude", cwd, true);
      migrateLegacyClaudeHooksJson(cwd, outErrors);

      // 2. MCP config in .claude/mcp.json and .mcp.json (project root)
      const claudeDir = path.join(cwd, ".claude");
      if (!fs.existsSync(claudeDir)) {
        fs.mkdirSync(claudeDir, { recursive: true });
      }
      const claudeMcpPath = path.join(claudeDir, "mcp.json");
      const rootMcpPath = path.join(cwd, ".mcp.json");

      for (const configPath of [claudeMcpPath, rootMcpPath]) {
        const mcpResult = readJsonConfigFile(configPath);
        if (mcpResult.status === "malformed") {
          const relPath = path.relative(cwd, configPath);
          console.error(
            `  ✕ Error: Malformed JSON in '${relPath}': ${mcpResult.error}. Preserving existing file without modification.`,
          );
          if (outErrors)
            outErrors.push(
              `Malformed JSON in '${relPath}': ${mcpResult.error}`,
            );
        } else {
          const existing = mcpResult.status === "valid" ? mcpResult.data : {};
          const servers =
            typeof existing.mcpServers === "object" &&
            existing.mcpServers !== null &&
            !Array.isArray(existing.mcpServers)
              ? existing.mcpServers
              : {};
          servers.septum = {
            command: "septum",
            args: ["serve"],
          };
          existing.mcpServers = servers;
          writeJsonFile(configPath, existing);
          const relPath = path.relative(cwd, configPath);
          configured.push(relPath);
        }
      }
      console.log(
        "  ✓ Configured Claude Code MCP server in '.claude/mcp.json' & '.mcp.json'.",
      );

      // 3. Lifecycle hooks in .claude/settings.json
      const claudeSettingsPath = path.join(cwd, ".claude", "settings.json");
      const claudeResult = readJsonConfigFile(claudeSettingsPath);
      if (claudeResult.status === "malformed") {
        console.error(
          `  ✕ Error: Malformed JSON in '.claude/settings.json': ${claudeResult.error}. Preserving existing file without modification.`,
        );
        if (outErrors)
          outErrors.push(
            `Malformed JSON in '.claude/settings.json': ${claudeResult.error}`,
          );
      } else {
        const claudeSettings =
          claudeResult.status === "valid" ? claudeResult.data : {};
        const claudeHooks =
          typeof claudeSettings.hooks === "object" &&
          claudeSettings.hooks !== null &&
          !Array.isArray(claudeSettings.hooks)
            ? claudeSettings.hooks
            : {};
        const preToolHooks: HookMatcherEntry[] = Array.isArray(
          claudeHooks.PreToolUse,
        )
          ? claudeHooks.PreToolUse
          : [];

        const hasSeptumHook = preToolHooks.some((h) => {
          if (Array.isArray(h?.hooks)) {
            return h.hooks.some(
              (hk) =>
                typeof hk?.command === "string" &&
                hk.command.includes("septum-pre-write"),
            );
          }
          return (
            typeof h?.command === "string" &&
            h.command.includes("septum-pre-write")
          );
        });
        const canonicalHook: HookMatcherEntry = {
          matcher: "Write|Edit|MultiEdit|NotebookEdit",
          hooks: [
            {
              type: "command",
              command:
                'sh -c \'ROOT="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)}"; case "$ROOT" in */.claude|*/.codex|*/.agents|*/.opencode) ROOT="$(dirname "$ROOT")" ;; esac; for d in .claude .codex .agents; do if [ -f "$ROOT/$d/hooks/septum-pre-write.sh" ]; then exec "$ROOT/$d/hooks/septum-pre-write.sh" --claude "$@"; fi; done; echo "[septum] Warning: septum-pre-write.sh not found under $ROOT" >&2; exit 0\'',
            },
          ],
        };
        const hasStaleClaudeHook = preToolHooks.some((h) => {
          const s = JSON.stringify(h);
          return (
            s.includes("septum-pre-write") &&
            (s.includes("--exit-code-2") || s.includes('ROOT=\\"$(pwd -P)\\"'))
          );
        });
        if (!hasSeptumHook) {
          preToolHooks.push(canonicalHook);
          claudeHooks.PreToolUse = preToolHooks;
          claudeSettings.hooks = claudeHooks;
          writeJsonFile(claudeSettingsPath, claudeSettings);
          console.log(
            "  ✓ Configured Claude Code lifecycle boundary guard: '.claude/settings.json'.",
          );
        } else {
          const cleanedHooks: HookMatcherEntry[] = [];
          for (const h of preToolHooks) {
            if (Array.isArray(h?.hooks)) {
              const userHooks = h.hooks.filter(
                (hk) =>
                  !(
                    typeof hk?.command === "string" &&
                    hk.command.includes("septum-pre-write")
                  ),
              );
              if (userHooks.length > 0) {
                cleanedHooks.push({ ...h, hooks: userHooks });
              }
            } else if (
              typeof h?.command === "string" &&
              h.command.includes("septum-pre-write")
            ) {
              // Dedicated single command hook, omit
            } else if (!JSON.stringify(h).includes("septum-pre-write")) {
              cleanedHooks.push(h);
            }
          }
          cleanedHooks.push(canonicalHook);
          claudeHooks.PreToolUse = cleanedHooks;
          claudeSettings.hooks = claudeHooks;
          writeJsonFile(claudeSettingsPath, claudeSettings);
          console.log(
            hasStaleClaudeHook
              ? "  ✓ Migrated Claude Code lifecycle boundary guard: '.claude/settings.json'."
              : "  ✓ Updated Claude Code lifecycle boundary guard: '.claude/settings.json'.",
          );
        }
        configured.push(".claude/settings.json");
      }

      return configured.length > 0 ? configured.join(" & ") : null;
    }

    case "codex": {
      const configured: string[] = [];

      // 1. Skills and Hook scripts in .codex/ (rules omitted as Codex CLI does not support rules/)
      scaffoldHarnessCustomizations(".codex", cwd, true, outErrors, {
        includeRules: false,
      });

      // 2. MCP config in .codex/config.toml
      const codexDir = path.join(cwd, ".codex");
      if (!fs.existsSync(codexDir)) {
        fs.mkdirSync(codexDir, { recursive: true });
      }
      const configTomlPath = path.join(codexDir, "config.toml");
      appendTomlMcpServer(configTomlPath, "septum", "septum", ["serve"], true);
      configured.push(".codex/config.toml");

      // 3. Lifecycle hooks in .codex/hooks.json
      const codexHooksPath = path.join(codexDir, "hooks.json");
      const hooksResult = readJsonConfigFile(codexHooksPath);
      if (hooksResult.status === "malformed") {
        console.error(
          `  ✕ Error: Malformed JSON in '.codex/hooks.json': ${hooksResult.error}. Preserving existing file without modification.`,
        );
        if (outErrors)
          outErrors.push(
            `Malformed JSON in '.codex/hooks.json': ${hooksResult.error}`,
          );
      } else {
        const codexHooksConfig =
          hooksResult.status === "valid" ? hooksResult.data : { hooks: {} };
        const originalHooks = JSON.stringify(codexHooksConfig);
        codexHooksConfig.hooks =
          typeof codexHooksConfig.hooks === "object" &&
          codexHooksConfig.hooks !== null &&
          !Array.isArray(codexHooksConfig.hooks)
            ? codexHooksConfig.hooks
            : {};
        const legacy = codexHooksConfig["septum-boundary-guard"];
        if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
          const unknownKeys = Object.keys(legacy).filter(
            (key) => !["PreToolUse", "PostToolUse"].includes(key),
          );
          if (unknownKeys.length) {
            const message = `Cannot migrate unknown legacy Codex hook fields: ${unknownKeys.join(", ")}. Preserving hooks.json.`;
            console.error(`  ✕ ${message}`);
            outErrors?.push(message);
            return configured.join(" & ");
          }
          for (const event of ["PreToolUse", "PostToolUse"]) {
            if (Array.isArray(legacy[event])) {
              codexHooksConfig.hooks[event] = [
                ...(codexHooksConfig.hooks[event] ?? []),
                ...legacy[event],
              ];
            }
          }
          delete codexHooksConfig["septum-boundary-guard"];
        }
        for (const entries of Object.values(codexHooksConfig.hooks)) {
          if (!Array.isArray(entries)) continue;
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i] as HookMatcherEntry | undefined;
            if (
              entry?.type === "command" &&
              typeof entry.command === "string" &&
              !entry.hooks
            ) {
              const { matcher, ...handler } = entry;
              entries[i] = {
                ...(matcher !== undefined ? { matcher } : {}),
                hooks: [handler],
              };
            }
          }
        }
        const preToolUse: HookMatcherEntry[] = Array.isArray(
          codexHooksConfig.hooks.PreToolUse,
        )
          ? codexHooksConfig.hooks.PreToolUse
          : [];

        const hasSeptumHook = preToolUse.some((h) => {
          if (Array.isArray(h?.hooks)) {
            return h.hooks.some(
              (hk) =>
                typeof hk?.command === "string" &&
                hk.command.includes("septum-pre-write"),
            );
          }
          return (
            typeof h?.command === "string" &&
            h.command.includes("septum-pre-write")
          );
        });
        const canonicalHook: HookMatcherEntry = {
          matcher: "Write|Edit|apply_patch",
          hooks: [
            {
              type: "command",
              command:
                'sh -c \'ROOT="${CODEX_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd -P)}"; case "$ROOT" in */.claude|*/.codex|*/.agents|*/.opencode) ROOT="$(dirname "$ROOT")" ;; esac; for d in .codex .claude .agents; do if [ -f "$ROOT/$d/hooks/septum-pre-write.sh" ]; then exec "$ROOT/$d/hooks/septum-pre-write.sh" --codex "$@"; fi; done; echo "[septum] Warning: septum-pre-write.sh not found under $ROOT" >&2; exit 0\'',
            },
          ],
        };
        if (!hasSeptumHook) {
          preToolUse.push(canonicalHook);
          codexHooksConfig.hooks.PreToolUse = preToolUse;
          writeJsonFile(codexHooksPath, codexHooksConfig);
          console.log(
            "  ✓ Configured Codex CLI lifecycle boundary guard: '.codex/hooks.json'.",
          );
        } else {
          const cleanedHooks: HookMatcherEntry[] = [];
          for (const h of preToolUse) {
            if (Array.isArray(h?.hooks)) {
              const remaining = h.hooks.filter(
                (hk) =>
                  !(
                    typeof hk?.command === "string" &&
                    hk.command.includes("septum-pre-write")
                  ),
              );
              if (remaining.length > 0)
                cleanedHooks.push({ ...h, hooks: remaining });
            } else if (
              typeof h?.command === "string" &&
              h.command.includes("septum-pre-write")
            ) {
              // Dedicated single command hook, omit
            } else if (!JSON.stringify(h).includes("septum-pre-write")) {
              cleanedHooks.push(h);
            }
          }
          cleanedHooks.push(canonicalHook);
          codexHooksConfig.hooks.PreToolUse = cleanedHooks;
          writeJsonFile(codexHooksPath, codexHooksConfig);
          console.log(
            "  ✓ Regenerated Codex CLI lifecycle boundary guard: '.codex/hooks.json'.",
          );
        }
        if (JSON.stringify(codexHooksConfig) !== originalHooks)
          writeJsonFile(codexHooksPath, codexHooksConfig);
        configured.push(".codex/hooks.json");
      }

      return configured.length > 0 ? configured.join(" & ") : null;
    }

    case "opencode": {
      const configured: string[] = [];

      // 1. Clean up legacy opencode/skills/ & .opencode/plugin/ singular artifacts, then install to .opencode/skills/
      const legacyOpenCodeSkillsDir = path.join(
        cwd,
        "opencode",
        "skills",
        "use-septum",
      );
      const legacyOpenCodeSkillFile = path.join(
        legacyOpenCodeSkillsDir,
        "SKILL.md",
      );
      if (fs.existsSync(legacyOpenCodeSkillFile)) {
        try {
          const legacyContent = fs.readFileSync(
            legacyOpenCodeSkillFile,
            "utf-8",
          );
          if (legacyContent.includes("use-septum")) {
            fs.rmSync(legacyOpenCodeSkillsDir, {
              recursive: true,
              force: true,
            });
          }
        } catch {
          // Best-effort cleanup
        }
      }
      scaffoldHarnessCustomizations(".opencode", cwd, force, outErrors, {
        includeRules: false,
        includeHooks: false,
      });
      configured.push(".opencode/ (skills)");

      // Boundary guard via OpenCode v2 plugin (.opencode/plugins/septum.ts), removing legacy singular .opencode/plugin/septum.ts
      const pluginPath = path.join(cwd, ".opencode", "plugins", "septum.ts");
      const pluginExisting = fs.existsSync(pluginPath)
        ? fs.readFileSync(pluginPath, "utf-8")
        : null;
      if (pluginExisting !== SEPTUM_OPENCODE_PLUGIN) {
        fs.mkdirSync(path.dirname(pluginPath), { recursive: true });
        fs.writeFileSync(pluginPath, SEPTUM_OPENCODE_PLUGIN, "utf-8");
        console.log(
          "  ✓ Deployed OpenCode boundary guard plugin: '.opencode/plugins/septum.ts'.",
        );
      }
      const singularPluginPath = path.join(
        cwd,
        ".opencode",
        "plugin",
        "septum.ts",
      );
      if (fs.existsSync(singularPluginPath)) {
        try {
          const singularExisting = fs.readFileSync(singularPluginPath, "utf-8");
          if (
            singularExisting.startsWith(SEPTUM_OPENCODE_PLUGIN_MARKER) ||
            singularExisting.includes("septum")
          ) {
            fs.rmSync(singularPluginPath, { force: true });
          }
        } catch {
          // Best-effort cleanup
        }
      }
      configured.push(".opencode/plugins/septum.ts");

      // 2. MCP config in opencode.json (project root)
      const configPath = path.join(cwd, "opencode.json");
      const result = readJsonConfigFile(configPath);
      if (result.status === "malformed") {
        console.error(
          `  ✕ Error: Malformed JSON in 'opencode.json': ${result.error}. Preserving existing file without modification.`,
        );
        if (outErrors)
          outErrors.push(`Malformed JSON in 'opencode.json': ${result.error}`);
      } else {
        const existing = result.status === "valid" ? result.data : {};
        const mcp =
          typeof existing.mcp === "object" &&
          existing.mcp !== null &&
          !Array.isArray(existing.mcp)
            ? existing.mcp
            : {};
        mcp.septum = {
          type: "local",
          command: ["septum", "serve"],
        };
        existing.mcp = mcp;
        writeJsonFile(configPath, existing);
        console.log("  ✓ Configured Opencode MCP server in 'opencode.json'.");
        configured.push("opencode.json");
      }

      return configured.join(" & ");
    }

    default:
      return null;
  }
}

function scaffoldHarnessCustomizations(
  harnessDirName: string,
  cwd: string = process.cwd(),
  _force: boolean = false,
  outErrors?: string[],
  options?: { includeRules?: boolean; includeHooks?: boolean },
): void {
  const targetDir = path.join(cwd, harnessDirName);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  // 1. Skill: <harnessDir>/skills/use-septum/SKILL.md
  // Clean up legacy skill folder if present
  const legacySkillDir = path.join(targetDir, "skills", "septum-map");
  if (fs.existsSync(legacySkillDir)) {
    try {
      fs.rmSync(legacySkillDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  const skillDir = path.join(targetDir, "skills", "use-septum");
  if (!fs.existsSync(skillDir)) {
    fs.mkdirSync(skillDir, { recursive: true });
  }
  const skillPath = path.join(skillDir, "SKILL.md");
  if (!fs.existsSync(skillPath)) {
    fs.writeFileSync(skillPath, SEPTUM_MAP_SKILL_TEMPLATE, "utf-8");
    console.log(
      `  ✓ Deployed AI Agent skill: '${harnessDirName}/skills/use-septum/SKILL.md'.`,
    );
  } else {
    const existing = fs.readFileSync(skillPath, "utf-8");
    if (existing !== SEPTUM_MAP_SKILL_TEMPLATE) {
      fs.writeFileSync(skillPath, SEPTUM_MAP_SKILL_TEMPLATE, "utf-8");
      console.log(
        `  ✓ Updated AI Agent skill: '${harnessDirName}/skills/use-septum/SKILL.md'.`,
      );
    }
  }

  // 2. Rule: <harnessDir>/rules/septum-boundary.md (Only supported natively by Gemini/Antigravity)
  if (options?.includeRules) {
    const rulesDir = path.join(targetDir, "rules");
    if (!fs.existsSync(rulesDir)) {
      fs.mkdirSync(rulesDir, { recursive: true });
    }
    const rulePath = path.join(rulesDir, "septum-boundary.md");
    if (!fs.existsSync(rulePath)) {
      fs.writeFileSync(rulePath, SEPTUM_RULES_TEMPLATE, "utf-8");
      console.log(
        `  ✓ Deployed AI Agent boundary rules: '${harnessDirName}/rules/septum-boundary.md'.`,
      );
    } else {
      const existing = fs.readFileSync(rulePath, "utf-8");
      if (existing !== SEPTUM_RULES_TEMPLATE) {
        fs.writeFileSync(rulePath, SEPTUM_RULES_TEMPLATE, "utf-8");
        console.log(
          `  ✓ Updated AI Agent boundary rules: '${harnessDirName}/rules/septum-boundary.md'.`,
        );
      }
    }
  }

  // Harnesses without a hook system (OpenCode: plugins; .agents: none) skip hook scaffolding.
  if (options?.includeHooks === false) return;

  // 3. Shared Hook Scripts: <harnessDir>/hooks/septum-pre-write.sh & septum-post-write.sh
  ensureHarnessHookScripts(harnessDirName, cwd, true);
  console.log(
    `  ✓ Deployed lifecycle hook scripts in '${harnessDirName}/hooks/'.`,
  );

  // 4. Hooks Config: <harnessDir>/hooks.json
  deployHarnessHooksJson(harnessDirName, cwd, true, outErrors);
}

function deployHarnessHooksJson(
  harnessDirName: string,
  cwd: string = process.cwd(),
  force: boolean = false,
  outErrors?: string[],
): void {
  // Codex uses the strict event schema installed by configureHarness, without a namespace wrapper.
  if (harnessDirName === ".codex") return;
  const targetDir = path.join(cwd, harnessDirName);
  const hooksJsonPath = path.join(targetDir, "hooks.json");
  const hooksResult = readJsonConfigFile(hooksJsonPath);
  if (hooksResult.status === "malformed") {
    console.error(
      `  ✕ Error: Malformed JSON in '${harnessDirName}/hooks.json': ${hooksResult.error}. Preserving existing file without modification.`,
    );
    if (outErrors)
      outErrors.push(
        `Malformed JSON in '${harnessDirName}/hooks.json': ${hooksResult.error}`,
      );
    return;
  }

  const existingHooks = hooksResult.status === "valid" ? hooksResult.data : {};
  const mergedHooks: Record<string, any> = { ...existingHooks };

  for (const [namespace, events] of Object.entries(SEPTUM_HOOKS_CONFIG)) {
    if (!mergedHooks[namespace] || typeof mergedHooks[namespace] !== "object") {
      mergedHooks[namespace] = { ...events };
      continue;
    }

    const targetNs = { ...mergedHooks[namespace] };
    const hasAnyHookArray =
      Array.isArray(targetNs.PreToolUse) || Array.isArray(targetNs.PostToolUse);

    if (!force && !hasAnyHookArray && targetNs.user_override) {
      continue;
    }

    for (const [eventName, templateEntries] of Object.entries(
      events as Record<string, HookMatcherEntry[]>,
    )) {
      const existingEntries: HookMatcherEntry[] = Array.isArray(
        targetNs[eventName],
      )
        ? [...targetNs[eventName]]
        : [];
      const isSeptumCommand = (cmd: unknown) =>
        typeof cmd === "string" &&
        (cmd.includes("septum-pre-write") || cmd.includes("septum-post-write"));
      // Legacy wrappers resolved the root via `pwd -P`, which is the .agents/ dir for Antigravity and never matched.
      const isStale = (cmd: unknown) =>
        typeof cmd === "string" &&
        isSeptumCommand(cmd) &&
        cmd.includes("pwd -P");
      const hasStale = existingEntries.some((entry) =>
        Array.isArray(entry?.hooks)
          ? entry.hooks.some((h) => isStale(h?.command))
          : isStale(entry?.command),
      );

      if (!force && !hasStale) {
        const hasManagedHook = existingEntries.some((entry) => {
          if (Array.isArray(entry?.hooks)) {
            return entry.hooks.some((h) => isSeptumCommand(h?.command));
          }
          return isSeptumCommand(entry?.command);
        });
        if (!hasManagedHook) {
          existingEntries.push(...templateEntries);
        }
      } else {
        const cleanedEntries: HookMatcherEntry[] = [];
        for (const entry of existingEntries) {
          if (Array.isArray(entry?.hooks)) {
            const userHooks = entry.hooks.filter(
              (h) => !isSeptumCommand(h?.command),
            );
            if (userHooks.length > 0) {
              cleanedEntries.push({ ...entry, hooks: userHooks });
            }
          } else if (isSeptumCommand(entry?.command)) {
            // Dedicated entry, omit
          } else if (
            !JSON.stringify(entry).includes("septum-pre-write") &&
            !JSON.stringify(entry).includes("septum-post-write")
          ) {
            cleanedEntries.push(entry);
          }
        }
        cleanedEntries.push(...templateEntries);
        targetNs[eventName] = cleanedEntries;
        continue;
      }
      targetNs[eventName] = existingEntries;
    }
    mergedHooks[namespace] = targetNs;
  }

  writeJsonFile(hooksJsonPath, mergedHooks);
  console.log(
    `  ✓ Configured AI Agent lifecycle hooks: '${harnessDirName}/hooks.json'.`,
  );
}

function ensureHarnessHookScripts(
  harnessDirName: string,
  cwd: string = process.cwd(),
  _force: boolean = false,
): { preWrite: string; postWrite: string } {
  const hooksDir = path.join(cwd, harnessDirName, "hooks");
  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const preWriteHook = path.join(hooksDir, "septum-pre-write.sh");
  fs.writeFileSync(preWriteHook, SEPTUM_PRE_WRITE_SCRIPT, "utf-8");
  try {
    fs.chmodSync(preWriteHook, 0o755);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `  Notice: Could not set executable permission on '${preWriteHook}': ${message}`,
    );
  }

  const postWriteHook = path.join(hooksDir, "septum-post-write.sh");
  fs.writeFileSync(postWriteHook, SEPTUM_POST_WRITE_SCRIPT, "utf-8");
  try {
    fs.chmodSync(postWriteHook, 0o755);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `  Notice: Could not set executable permission on '${postWriteHook}': ${message}`,
    );
  }

  return { preWrite: preWriteHook, postWrite: postWriteHook };
}

// Backward-compatibility wrapper for Antigravity (.agents)
export function ensureSharedHookScripts(
  cwd: string,
  force: boolean = false,
): { preWrite: string; postWrite: string } {
  return ensureHarnessHookScripts(".agents", cwd, force);
}

// Backward-compatibility wrapper for Antigravity (.agents)
export function scaffoldAgentCustomizations(
  cwd: string,
  force: boolean = false,
  outErrors?: string[],
): void {
  scaffoldHarnessCustomizations(".agents", cwd, force, outErrors, {
    includeRules: true,
  });
}

export function appendTomlMcpServer(
  tomlPath: string,
  serverName: string,
  command: string,
  args: string[],
  _force: boolean = false,
): void {
  let existingContent = "";
  if (fs.existsSync(tomlPath)) {
    existingContent = fs.readFileSync(tomlPath, "utf-8");
  }

  const tableHeader = `[mcp_servers.${serverName}]`;
  const formattedArgs = JSON.stringify(args);
  const block = `\n${tableHeader}\ncommand = "${command}"\nargs = ${formattedArgs}\n`;

  const mcpServersKeyPattern = `(?:"mcp_servers"|'mcp_servers'|mcp_servers)`;
  const serverKeyPattern = `(?:"${serverName}"|'${serverName}'|${serverName})`;
  const activeTableHeaderRegex = new RegExp(
    `^[ \\t]*\\[[ \\t]*${mcpServersKeyPattern}[ \\t]*\\.[ \\t]*${serverKeyPattern}[ \\t]*\\][ \\t]*(?:#.*)?$`,
    "m",
  );
  const hasActiveTable = activeTableHeaderRegex.test(existingContent);

  if (hasActiveTable) {
    const sectionRegex = new RegExp(
      `(?:^|\\n)[ \\t]*\\[[ \\t]*${mcpServersKeyPattern}[ \\t]*\\.[ \\t]*${serverKeyPattern}[ \\t]*\\][ \\t]*(?:#.*)?\\r?\\n[\\s\\S]*?(?=\\r?\\n[ \\t]*\\[|$)`,
    );
    if (sectionRegex.test(existingContent)) {
      const updated = existingContent.replace(
        sectionRegex,
        `\n${tableHeader}\ncommand = "${command}"\nargs = ${formattedArgs}\n`,
      );
      fs.writeFileSync(tomlPath, updated.trimStart(), "utf-8");
      return;
    }
    return;
  }

  fs.writeFileSync(
    tomlPath,
    (existingContent.trim() ? existingContent.trim() + "\n" : "") + block,
    "utf-8",
  );
}
