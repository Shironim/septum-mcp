import { z } from "zod";

export const DEFAULT_IGNORE_PATTERNS = [
  "node_modules/**",
  "vendor/**",
  "dist/**",
  "build/**",
  "out/**",
  "target/**",
  "coverage/**",
  ".venv/**",
  "venv/**",
  "__pycache__/**",
  "tests/**",
  "test/**",
  "__tests__/**",
  "e2e/**",
  "playwright/**",
  "scripts/**",
  "bin/**",
  ".git/**",
  ".septum/**",
];

export const FolderLabelEntrySchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, "Folder label is required")
    .max(64, "Folder label must be at most 64 characters")
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, "Folder label must start with alphanumeric and contain only letters, digits, '.', '_' or '-'"),
  note: z.string().trim().max(240).optional(),
  confirmed_at: z.string().optional(),
});

export const DomainConfigSchema = z.object({
  root: z.string().min(1, "root path cannot be empty"),
  description: z.string().optional(),
  allowed_dependencies: z.array(z.string()).default([]),
  forbidden_dependencies: z.array(z.string()).default([]),
  archetypes: z.record(z.string(), z.string()).optional().default({}),
});

export const SeptumConfigSchema = z.object({
  version: z.string().default("1.0"),
  settings: z
    .object({
      enforcement: z.enum(["strict", "warn"]).default("warn"),
      db_path: z.string().default(".septum/septum.db"),
      ignore_patterns: z
        .array(z.string())
        .default(() => [...DEFAULT_IGNORE_PATTERNS]),
      folder_labels: z.record(z.string(), FolderLabelEntrySchema).default({}),
    })
    .default(() => ({
      enforcement: "warn" as const,
      db_path: ".septum/septum.db",
      ignore_patterns: [...DEFAULT_IGNORE_PATTERNS],
      folder_labels: {},
    })),
  domains: z.record(z.string(), DomainConfigSchema).default({}),
});

export type ValidatedSeptumConfig = z.infer<typeof SeptumConfigSchema>;
