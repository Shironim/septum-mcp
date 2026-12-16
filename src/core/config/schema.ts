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
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
      "Folder label must start with alphanumeric and contain only letters, digits, '.', '_' or '-'",
    ),
  note: z.string().trim().max(240).optional(),
  confirmed_at: z.string().optional(),
});

export const DomainRoleSchema = z.enum([
  "module",
  "composition_root",
  "shared",
  "platform",
]);

export const LayerRuleSchema = z.object({
  layer: z.string().trim().min(1, "Layer name cannot be empty"),
  patterns: z.array(z.string().trim().min(1)).optional(),
  allowed_layers: z.array(z.string().trim().min(1)).optional(),
  forbidden_layers: z.array(z.string().trim().min(1)).optional(),
  forbidden_imports: z.array(z.string().trim().min(1)).optional(),
});

export const ConcernRuleSchema = z.object({
  concern: z.string().trim().min(1, "Concern name cannot be empty"),
  call_patterns: z
    .array(z.string().trim().min(1))
    .min(1, "At least one call_pattern is required"),
  allowed_layers: z
    .array(z.string().trim().min(1))
    .min(1, "At least one allowed_layer is required"),
  forbidden_layers: z.array(z.string().trim().min(1)).optional(),
});

export const ArchitectureThresholdsSchema = z.object({
  bloated_file_lines: z.number().int().min(100).optional(),
  bloated_file_lines_by_language: z
    .record(z.string(), z.number().int().min(100))
    .optional(),
  mixed_responsibility_subsystems: z.number().int().min(2).default(3),
  lcom_min_stateful_methods: z.number().int().min(2).default(4),
  coarse_domain_max_files: z.number().int().min(10).default(150),
  coarse_domain_file_share: z.number().min(0.1).max(1).default(0.5),
});

export const DomainConfigSchema = z.object({
  root: z.string().min(1, "root path cannot be empty"),
  role: DomainRoleSchema.optional(),
  description: z.string().optional(),
  allowed_dependencies: z.array(z.string()).default([]),
  forbidden_dependencies: z.array(z.string()).default([]),
  archetypes: z.record(z.string(), z.string()).optional().default({}),
  layer_policy: z.array(LayerRuleSchema).optional(),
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
      layer_policy: z.array(LayerRuleSchema).default([]),
      concern_rules: z.array(ConcernRuleSchema).default([]),
      architecture_thresholds: ArchitectureThresholdsSchema.optional(),
    })
    .default(() => ({
      enforcement: "warn" as const,
      db_path: ".septum/septum.db",
      ignore_patterns: [...DEFAULT_IGNORE_PATTERNS],
      folder_labels: {},
      layer_policy: [],
      concern_rules: [],
    })),
  domains: z.record(z.string(), DomainConfigSchema).default({}),
});

export type ValidatedSeptumConfig = z.infer<typeof SeptumConfigSchema>;
